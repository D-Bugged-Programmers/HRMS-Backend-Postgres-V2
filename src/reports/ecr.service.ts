// Purpose: Builds the monthly EPFO ECR 2.0 upload file (and a pre-upload check) from locked payroll.
// Responsibilities: reads finalized PayrollRun snapshots (regular and final-settlement runs, merged to one line per
//   member), decrypts the UAN, resolves the PF wage ceiling in force, and hands the rows to buildEcr.
// Important: the PF wage base is the one payroll stored on each run, never recomputed here.
import { epfAdminTopUp, pfAdminRule } from './epf-admin-minimum';
import { BrandingLookupService } from '../company-brands/branding-lookup.service';
import { EXPORTABLE_RUNS } from '../payroll/exportable-runs';
import { Inject, Injectable } from '@nestjs/common';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { SALARY_COMPONENT_CODES } from '../common/reserved-codes';
import { buildEcr, type EcrMemberInput } from './ecr-builder';

interface Line {
  code: string;
  amount: number;
  wages?: number;
  breakup?: { eps: number; epf: number; epsWages?: number };
}

// Settlement lines that are not wages for PF purposes.
const NON_WAGE_SETTLEMENT = new Set([
  'GRATUITY',
  'LEAVE_ENCASHMENT',
  'REIMBURSEMENT',
  'BONUS',
]);

const linesOf = (json: unknown): Line[] => (json as Line[] | null) ?? [];
const amountOf = (lines: unknown, code: string): number =>
  linesOf(lines).find((l) => l.code === code)?.amount ?? 0;

// The wording for the EPFO member-exit reason, from how the employee left.
const EXIT_REASON_TEXT: Record<string, string> = {
  RESIGNED: 'Cessation of service (resignation)',
  RELEASED: 'Cessation of service (released)',
  TERMINATED: 'Cessation of service (termination)',
  ABSCONDED: 'Cessation of service (absconded)',
};

@Injectable()
export class EcrService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly brandingLookup: BrandingLookupService,
  ) {}

  // Members whose last working day falls in the month, with the date of exit the EPFO member portal asks for - filled from
  // the exit itself so HR copies it instead of working it out. Only settled exits (processed or paid) are listed.
  async exitsInMonth(month: number, year: number, organizationId: string) {
    const pad = (n: number) => String(n).padStart(2, '0');
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const settlements = await this.scopedPrisma.settlement.findMany({
      where: {
        organizationId,
        status: { in: ['PROCESSED', 'PAID'] },
        lastWorkingDay: {
          gte: `${year}-${pad(month)}-01`,
          lte: `${year}-${pad(month)}-${pad(last)}`,
        },
      },
      select: { employeeId: true, lastWorkingDay: true },
      orderBy: { lastWorkingDay: 'asc' },
    });
    if (settlements.length === 0) return [];
    const ids = settlements.map((s) => s.employeeId);
    const [users, cases] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where: { organizationId, id: { in: ids } },
        select: { id: true, name: true, personalData: true },
      }),
      this.scopedPrisma.offboardingCase.findMany({
        where: { organizationId, employeeId: { in: ids } },
        orderBy: { createdAt: 'desc' },
        select: { employeeId: true, exitStatus: true },
      }),
    ]);
    const userById = new Map(users.map((u) => [u.id, u]));
    const statusById = new Map<string, string>();
    for (const c of cases)
      if (!statusById.has(c.employeeId))
        statusById.set(c.employeeId, c.exitStatus);
    return settlements.map((s) => {
      const u = userById.get(s.employeeId);
      const pd = (u?.personalData ?? {}) as Record<string, unknown>;
      return {
        employeeId: s.employeeId,
        name: u?.name ?? '',
        uan: typeof pd.uanNumber === 'string' ? pd.uanNumber.trim() : '',
        dateOfExit: s.lastWorkingDay.slice(0, 10),
        reason:
          EXIT_REASON_TEXT[statusById.get(s.employeeId) ?? ''] ??
          'Cessation of service',
      };
    });
  }

  /**
   * PF on arrears paid in this month, one row per member and original month. A working statement for filing the arrear
   * return, not an EPFO upload file.
   */
  async arrears(month: number, year: number, organizationId: string, companyId?: string) {
    const scope = await this.brandingLookup.companyScope(organizationId, companyId);
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: { organizationId, month, year, ...EXPORTABLE_RUNS, ...scope.runWhere },
      orderBy: [{ isFinalSettlement: 'asc' }, { createdAt: 'asc' }],
    });
    const paid = runs
      .map((r) => ({
        run: r,
        employee: amountOf(r.deductions, 'PF_ARREAR'),
        employer: amountOf(r.employerContributions, 'PF_EMPLOYER_ARREAR'),
        charges: amountOf(r.employerContributions, 'PF_CHARGES_ARREAR'),
      }))
      .filter((x) => x.employee || x.employer || x.charges);
    const users = paid.length
      ? await this.scopedPrisma.user.findMany({
          where: { organizationId, id: { in: paid.map((x) => x.run.employeeId) } },
          select: { id: true, name: true, personalData: true },
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    return paid.flatMap(({ run, employee, employer, charges }) => {
      const u = userById.get(run.employeeId);
      const uan = String((u?.personalData as Record<string, unknown> | null)?.uanNumber ?? '').trim();
      const member = { uan, name: u?.name ?? '' };
      const entries = (Array.isArray(run.arrearsDetail) ? run.arrearsDetail : []) as {
        month?: number;
        year?: number;
        amount?: number;
        pf?: number;
        pfEmployer?: number;
        pfCharges?: number;
      }[];
      const rows = entries
        .filter((e) => e.pf || e.pfEmployer || e.pfCharges)
        .map((e) => ({
          ...member,
          forMonth: `${String(e.month).padStart(2, '0')}-${e.year}`,
          arrears: e.amount ?? 0,
          employeePf: e.pf ?? 0,
          employerPf: e.pfEmployer ?? 0,
          charges: e.pfCharges ?? 0,
        }));
      const total = (k: 'employeePf' | 'employerPf' | 'charges') => rows.reduce((s, x) => s + x[k], 0);
      // The payslip lines are what was paid: where the saved months do not add up to them, show the lines.
      return total('employeePf') === employee && total('employerPf') === employer && total('charges') === charges
        ? rows
        : [{ ...member, forMonth: '', arrears: amountOf(run.earnings, 'ARREARS'), employeePf: employee, employerPf: employer, charges }];
    });
  }

  async build(
    month: number,
    year: number,
    organizationId: string,
    opts: { skipInvalid: boolean; companyId?: string },
  ) {
    // One company's return: only its people, and its own EPFO establishment code.
    const scope = await this.brandingLookup.companyScope(
      organizationId,
      opts.companyId,
    );
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const asOf = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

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
    // Only members who are on PF this month (a PF line, even a zero one for a full-LOP month).
    const pfRuns = runs.filter(
      (r) =>
        linesOf(r.deductions).some(
          (l) => l.code === SALARY_COMPONENT_CODES.PF,
        ) ||
        linesOf(r.employerContributions).some(
          (l) => l.code === SALARY_COMPONENT_CODES.PF_EMPLOYER,
        ),
    );

    const ids = [...new Set(pfRuns.map((r) => r.employeeId))];
    // Top-level read: the UAN is encrypted at rest and only this form of read decrypts it.
    const users = ids.length
      ? await this.scopedPrisma.user.findMany({
          where: { organizationId, id: { in: ids } },
          select: { id: true, name: true, personalData: true },
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));

    const merged = new Map<string, EcrMemberInput>();
    for (const r of pfRuns) {
      const u = userById.get(r.employeeId);
      const pd = (u?.personalData ?? {}) as Record<string, unknown>;
      const employerLine = linesOf(r.employerContributions).find(
        (l) => l.code === SALARY_COMPONENT_CODES.PF_EMPLOYER,
      );
      const employeePf = amountOf(r.deductions, SALARY_COMPONENT_CODES.PF);
      const att = (r.attendanceSummary ?? {}) as {
        lopDays?: number;
        unpaidLeaveDays?: number;
      };
      const gross = r.isFinalSettlement
        ? linesOf(r.earnings)
            .filter((l) => !NON_WAGE_SETTLEMENT.has(l.code))
            .reduce((s, l) => s + (l.amount || 0), 0)
        : // Arrears are filed in their own return, not in the month's regular one.
          r.grossSalary -
          linesOf(r.earnings)
            .filter((l) => l.code === 'ARREARS')
            .reduce((s, l) => s + (l.amount || 0), 0);
      const cur = merged.get(r.employeeId) ?? {
        uan: typeof pd.uanNumber === 'string' ? pd.uanNumber.trim() : '',
        name: u?.name ?? '',
        grossWages: 0,
        epfWages: 0,
        epfContribution: 0,
        epsContribution: 0,
        employerEpfShare: 0,
        ncpDays: 0,
      };
      cur.grossWages += gross;
      // Runs saved before wages were recorded: back out the base from the 12% employee share.
      cur.epfWages += employerLine?.wages ?? Math.round(employeePf / 0.12);
      cur.epfContribution += employeePf;
      cur.epsContribution += employerLine?.breakup?.eps ?? 0;
      // A member enrolled in EPS part-way through the month has EPS wages for those days only.
      if (employerLine?.breakup?.epsWages !== undefined)
        cur.epsWages = (cur.epsWages ?? 0) + employerLine.breakup.epsWages;
      cur.employerEpfShare += employerLine?.breakup?.epf ?? 0;
      cur.ncpDays += (att.lopDays ?? 0) + (att.unpaidLeaveDays ?? 0);
      merged.set(r.employeeId, cur);
    }

    const [version, settings, org] = await Promise.all([
      this.scopedPrisma.statutoryConfigVersion.findFirst({
        where: { organizationId, module: 'PF', effectiveFrom: { lte: asOf } },
        orderBy: { effectiveFrom: 'desc' },
      }),
      this.scopedPrisma.payrollSettings.findFirst({
        where: { organizationId },
      }),
      this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { epfoEstablishmentCode: true },
      }),
    ]);
    const wageCeiling =
      (version?.config as { wageCeiling?: number } | undefined)?.wageCeiling ??
      settings?.pfWageCeiling ??
      15000;

    const result = buildEcr([...merged.values()], { wageCeiling, daysInMonth });
    // The administration charge has a monthly minimum for the establishment.
    const adminTopUp = epfAdminTopUp(runs, await pfAdminRule(this.scopedPrisma, organizationId, month, year));
    const errors = result.issues.filter((i) => i.level === 'error');

    // The challan the same figures lead to (due on the 15th of the next month).
    const sumCode = (code: string) =>
      pfRuns.reduce((s, r) => s + amountOf(r.employerContributions, code), 0);
    // Members the file leaves out (no UAN, say) are still owed, so the challan counts them and says so.
    const leftOut = result.skippedDues.epfAccount01 + result.skippedDues.epsAccount10;
    const warning = result.skipped.length
      ? `Includes ${result.skipped.length} member(s) who are not in the upload file (${result.skipped.slice(0, 3).map((s) => s.name).join(', ')}${result.skipped.length > 3 ? ' and others' : ''}): A/c 01 and A/c 10 for them come to ₹${leftOut.toLocaleString('en-IN')}. Fix their details before filing, or file them separately.`
      : undefined;
    const dueMonth = month === 12 ? 1 : month + 1;
    const dueYear = month === 12 ? year + 1 : year;
    const estCode =
      (scope.registration
        ? scope.registration.epfoEstablishmentCode
        : org?.epfoEstablishmentCode
      )?.trim() || '';
    return {
      month,
      year,
      wageCeiling,
      fileName: `ECR_${(estCode || 'ESTABLISHMENT').replace(/[^A-Za-z0-9]/g, '')}_${String(month).padStart(2, '0')}${year}.txt`,
      establishmentCode: estCode,
      company: scope.company,
      // A sister company with no EPFO code on file: say so, instead of printing the parent's.
      establishmentCodeMissing: !!scope.company && !estCode,
      content: result.lines.join('\r\n'),
      members: merged.size,
      lines: result.lines.length,
      issues: result.issues,
      errors,
      ready: errors.length === 0 && result.lines.length > 0,
      totals: result.totals,
      challan: {
        dueDate: `${dueYear}-${String(dueMonth).padStart(2, '0')}-15`,
        epfAccount01: result.totals.epfContribution + result.totals.epfEpsDiff + result.skippedDues.epfAccount01,
        epsAccount10: result.totals.epsContribution + result.skippedDues.epsAccount10,
        warning,
        edliAccount21: sumCode('EDLI_EMPLOYER'),
        adminAccount02: sumCode('EPF_ADMIN_EMPLOYER') + adminTopUp,
        // PF on arrears is paid with its own (arrear) return: not in the accounts above or in this file.
        arrearContribution: runs.reduce(
          (s, r) => s + amountOf(r.deductions, 'PF_ARREAR') + amountOf(r.employerContributions, 'PF_EMPLOYER_ARREAR'),
          0,
        ),
        arrearCharges: runs.reduce((s, r) => s + amountOf(r.employerContributions, 'PF_CHARGES_ARREAR'), 0),
        note: adminTopUp > 0
          ? `The administration charge includes ₹${adminTopUp.toLocaleString('en-IN')} to meet EPFO's monthly minimum — confirm the payable amount on the portal.`
          : 'Confirm the payable amount on the EPFO portal.',
      },
      skipInvalid: opts.skipInvalid,
    };
  }
}
