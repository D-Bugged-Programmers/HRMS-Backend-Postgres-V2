// Purpose: Manages per-employee, per-financial-year tax declarations (regime choice, 80C/80D/etc.
// deductions, HRA/LTA inputs) that PayrollService.calculatePayroll reads for TDS calculation.
// Responsibilities: Owns self-vs-other employeeId resolution (an EMPLOYEE is always forced to their own
// record) and upsert-by-(employee, financialYear).
// Important: upsert()'s isOwnDeclaration check is identity-based, not role-based — an HR/Admin caller
// editing their OWN declaration can never set `status` themselves (closing a self-verification loophole),
// even though they could set it freely when editing someone else's.
import { markOpenPayrollStale } from '../payroll/payroll-period-guard';
import { markPayrollStaleForFinancialYear } from '../payroll/payroll-period-guard';
import { isMetroCity } from '../common/hra-cities';
import { ageOnFYEnd, taxYearLabel } from '../common/tax-year';
import { employeeDob } from '../payroll/fy-employment';
import { declarationLimitErrors } from './declaration-limits';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import {
  EmployeeTaxDeclaration,
  NotificationCategory,
  PayrollRunStatus,
  Prisma,
  Role,
  TaxDeclarationStatus,
  TaxRegime,
  User,
} from '@prisma/client';
import { isKeyAllowedForOrg, signFileToken } from '../files/file-token';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { UpsertTaxDeclarationDto } from './dto/upsert-tax-declaration.dto';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { assertManagerDeptScope } from '../common/dept-scope';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { PayrollSettingsService } from '../payroll-settings/payroll-settings.service';
import { getFinancialYear } from '../payroll-settings/financial-year';
import { decideRegimeChange, regimeChangeStatus } from './regime-rules';

type Actor = Omit<User, 'password'>;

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

export interface StoredProof {
  section: string;
  fileUrl: string;
  fileName: string;
  uploadedAt?: string;
}

function proofList(value: unknown): StoredProof[] {
  return Array.isArray(value) ? (value as StoredProof[]) : [];
}

// Proof files come back as short-lived signed links for viewing; `fileUrl` stays the stored key so a save can send
// the list back unchanged.
function withSignedProofs<T extends { proofs: unknown }>(
  declaration: T,
  organizationId: string,
): T & { proofs: (StoredProof & { viewUrl: string })[] } {
  return {
    ...declaration,
    proofs: proofList(declaration.proofs).map((p) => ({
      ...p,
      viewUrl: `/files/${signFileToken(organizationId, p.fileUrl)}`,
    })),
  };
}

@Injectable()
export class TaxDeclarationsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly payrollSettingsService: PayrollSettingsService,
  ) {}

  // Org-wide "employee can't see or do anything on Tax Declaration" switch
  // (Organization Settings > General Settings > Payroll & Attendance). Only
  // gates the EMPLOYEE role specifically — an ADMIN/HR/MANAGER caller still
  // reaches their own declaration (they may need to file one too) and can
  // always manage anyone else's regardless of this setting.
  private async assertEnabledForEmployee(
    actor: Actor,
    organizationId: string,
  ): Promise<void> {
    if (actor.role !== Role.EMPLOYEE) return;
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { orgPayrollAttendancePrefs: true },
    });
    const prefs = (org?.orgPayrollAttendancePrefs ?? {}) as {
      enableTaxDeclaration?: boolean;
    };
    if (prefs.enableTaxDeclaration === false) {
      throw new ForbiddenException(
        'Tax Declaration is currently disabled for your organization.',
      );
    }
  }

  // The years an employee can file for: the previous financial year and the current one, worked out from the
  // organisation's own financial-year start month (April by default). The next year is not offered because upsert()
  // refuses it until it begins, and it joins the list by itself on that day. Oldest first; `current` is the default.
  async financialYears(
    organizationId: string,
  ): Promise<{ current: string; years: string[] }> {
    const settings =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const today = new Date();
    const current = getFinancialYear(
      today.getMonth() + 1,
      today.getFullYear(),
      settings.financialYearStartMonth,
    );
    const startYear = Number(current.slice(0, 4));
    const previous = `${startYear - 1}-${String(startYear % 100).padStart(2, '0')}`;
    return { current, years: [previous, current] };
  }

  // Everything the regime rules need to know about one employee and year.
  private async regimeContext(
    employeeId: string,
    financialYear: string,
    current: TaxRegime,
    changesUsed: number,
    organizationId: string,
  ) {
    const settings =
      await this.payrollSettingsService.getOrCreate(organizationId);
    const today = new Date();
    const currentFinancialYear = getFinancialYear(
      today.getMonth() + 1,
      today.getFullYear(),
      settings.financialYearStartMonth,
    );
    const payrollRuns = await this.scopedPrisma.payrollRun.count({
      where: {
        organizationId,
        employeeId,
        financialYear,
        isFinalSettlement: false,
        // An empty DRAFT created by clicking Draft is not payroll yet, so it must not use up the one regime change.
        status: { not: PayrollRunStatus.DRAFT },
      },
    });
    return {
      current,
      changesUsed,
      payrollStarted: payrollRuns > 0,
      isCurrentYear: financialYear === currentFinancialYear,
      employeeChangeAllowed: settings.taxRegimeEmployeeChange,
      cutoffMonth: settings.taxRegimeCutoffMonth ?? null,
      fyStartMonth: settings.financialYearStartMonth,
      currentMonth: today.getMonth() + 1,
    };
  }

  async get(
    employeeIdParam: string | undefined,
    financialYear: string | undefined,
    actor: Actor,
    organizationId: string,
  ) {
    await this.assertEnabledForEmployee(actor, organizationId);

    // EMPLOYEE always gets forced to their own record — an employeeId
    // query param must be ignored for that role, or they could view a
    // co-worker's declaration just by guessing/passing another id. Every
    // other role defaults to their own record when no employeeId is given
    // (this is what lets ADMIN/HR/MANAGER use the self-service "my
    // declaration" page, which never sends employeeId, same as EMPLOYEE
    // does) but can still pass one explicitly to view someone else's.
    const employeeId =
      actor.role === Role.EMPLOYEE ? actor.id : (employeeIdParam ?? actor.id);
    if (!employeeId || !financialYear) {
      throw new BadRequestException(
        'employeeId and financialYear are required.',
      );
    }
    await this.assertEmployeeInOrg(employeeId, organizationId);
    if (employeeId !== actor.id) {
      // A manager has no access to anyone else's investment declaration.
      if (actor.role === Role.MANAGER) throw new ForbiddenException("Not authorized to view this employee's declaration.");
      await assertManagerDeptScope(
        this.scopedPrisma,
        actor,
        organizationId,
        employeeId,
      );
    }

    const declaration =
      await this.scopedPrisma.employeeTaxDeclaration.findFirst({
        where: { organizationId, employeeId, financialYear },
      });
    // Whether the employee may change regime now, and why not - the screen shows it instead of letting them try.
    const regimeRule = regimeChangeStatus(
      await this.regimeContext(
        employeeId,
        financialYear,
        declaration?.regimeChosen ?? TaxRegime.NEW,
        declaration?.regimeChangeCount ?? 0,
        organizationId,
      ),
    );
    return {
      declaration: declaration && withSignedProofs(declaration, organizationId),
      // The regime that has actually been chosen and saved; null until someone has, even when a row exists.
      savedRegime: declaration?.regimeConfirmed ? declaration.regimeChosen : null,
      regimeRule,
    };
  }

  private async assertEmployeeInOrg(
    employeeId: string,
    organizationId: string,
  ) {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
      select: { id: true },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
  }

  async upsert(
    dto: UpsertTaxDeclarationDto,
    actor: Actor,
    organizationId: string,
  ) {
    await this.assertEnabledForEmployee(actor, organizationId);

    // Same self-resolution as get() above, including the same EMPLOYEE
    // guard — an EMPLOYEE must never be able to write another employee's
    // declaration by passing dto.employeeId.
    const employeeId =
      actor.role === Role.EMPLOYEE ? actor.id : (dto.employeeId ?? actor.id);

    // Identity-based, not role-based — closes the gap where an HR/Admin
    // editing their OWN record could self-verify. Any caller editing
    // someone else's declaration may set status; editing your own never
    // can, regardless of your role.
    const isOwnDeclaration = employeeId === actor.id;
    // Writing someone else's declaration (marking it VERIFIED, setting Section 89 relief, correcting figures) is an
    // HR/Admin job - a manager may read their department's declarations but never change one.
    if (
      !isOwnDeclaration &&
      actor.role !== Role.ADMIN &&
      actor.role !== Role.HR
    ) {
      throw new ForbiddenException(
        "Only HR or an Admin can change another employee's tax declaration.",
      );
    }
    // Investment figures (80C, HRA, regime, other income, ...) are the employee's own declaration: HR/Admin see them
    // read-only. What they may still do on someone else's record is the HR work - set the status (verify / reopen)
    // and Section 89 relief (from the Form 10E they computed).
    // An Admin answers to no HR: they may edit the figures of any declaration, their own included, without waiting
    // for HR to reopen it or enter anything on their behalf.
    const isAdmin = actor.role === Role.ADMIN;
    if (!isOwnDeclaration && !isAdmin) {
      const HR_ONLY_KEYS = new Set([
        'employeeId',
        'financialYear',
        'status',
        'section89Relief',
      ]);
      const touched = Object.entries(dto as unknown as Record<string, unknown>)
        .filter(([k, v]) => v !== undefined && !HR_ONLY_KEYS.has(k))
        .map(([k]) => k);
      if (touched.length > 0) {
        throw new ForbiddenException(
          "An employee's investment declaration is view-only for HR and Admin - the employee enters it themselves. You can verify it or set Section 89 relief.",
        );
      }
    }
    if (!isOwnDeclaration) {
      // A manager has no access to anyone else's investment declaration.
      if (actor.role === Role.MANAGER) throw new ForbiddenException("Not authorized to view this employee's declaration.");
      await assertManagerDeptScope(
        this.scopedPrisma,
        actor,
        organizationId,
        employeeId,
      );
    }

    // The target must be an employee of THIS organisation — without it an Admin of another tenant could create a
    // declaration (and timeline entries) pointing at someone else's employee id.
    await this.assertEmployeeInOrg(employeeId, organizationId);

    const existing = await this.scopedPrisma.employeeTaxDeclaration.findFirst({
      where: { organizationId, employeeId, financialYear: dto.financialYear },
    });

    // Tax a previous employer deducted cannot be more than the income it paid - without this check a typo (or a
    // deliberate inflated figure) is credited against this year's tax and the employee's TDS drops too low.
    if (
      dto.previousEmployerIncome !== undefined ||
      dto.previousEmployerTDS !== undefined
    ) {
      const income =
        dto.previousEmployerIncome ?? existing?.previousEmployerIncome ?? 0;
      const tds = dto.previousEmployerTDS ?? existing?.previousEmployerTDS ?? 0;
      if (tds > income) {
        throw new BadRequestException(
          `Tax deducted by the previous employer (${tds}) cannot be more than the income paid by it (${income}).`,
        );
      }
    }

    if (isOwnDeclaration) {
      // Locked once submitted — the whole point of "submit" is that it's
      // final; further self-edits (including re-submitting) are rejected
      // outright. HR/Admin can still reopen it by setting status back to
      // DRAFT via their own (non-own-declaration) edit path below.
      // The lock does not apply to an Admin editing their own declaration (see isAdmin above).
      if (
        !isAdmin &&
        existing &&
        existing.status !== TaxDeclarationStatus.DRAFT
      ) {
        // Once submitted only the regime may still be changed (within the rules below); every figure stays locked.
        const otherEdits = Object.entries(
          dto as unknown as Record<string, unknown>,
        ).filter(
          ([k, v]) =>
            v !== undefined &&
            !['employeeId', 'financialYear', 'regimeChosen', 'proofs'].includes(
              k,
            ),
        );
        // Proofs are usually sent after submitting (the proof window); once HR has verified, they are final too.
        if (
          dto.proofs !== undefined &&
          existing.status === TaxDeclarationStatus.VERIFIED
        ) {
          throw new BadRequestException(
            `Your declaration for ${taxYearLabel(dto.financialYear)} has been verified, so its proofs can no longer be changed. Ask HR to reopen it.`,
          );
        }
        if (otherEdits.length > 0) {
          throw new BadRequestException(
            `Your declaration for ${taxYearLabel(dto.financialYear)} has already been submitted and can no longer be changed. Only your tax regime can still be changed, once a year.`,
          );
        }
      }

      // "Next FY opens in April" — an employee can't start/edit a
      // declaration for a financial year that hasn't begun yet under the
      // org's own financialYearStartMonth (April by default). Only gates
      // own-declaration writes; HR/Admin editing on someone's behalf keeps
      // the flexibility to process things early if genuinely needed.
      const settings =
        await this.payrollSettingsService.getOrCreate(organizationId);
      const today = new Date();
      const currentFinancialYear = getFinancialYear(
        today.getMonth() + 1,
        today.getFullYear(),
        settings.financialYearStartMonth,
      );
      if (dto.financialYear > currentFinancialYear) {
        throw new BadRequestException(
          `${taxYearLabel(dto.financialYear)} hasn't started yet — it opens for declarations in ${MONTH_NAMES[settings.financialYearStartMonth]}.`,
        );
      }
    }

    // Submitting locks the declaration in for TDS, so it goes by the regime already saved: never one that was only picked
    // on screen, sent along with the submission, or filled in by the column's default.
    const submitting = isOwnDeclaration && dto.submit === true;
    if (submitting) {
      if (!existing?.regimeConfirmed) {
        throw new BadRequestException('Save your tax regime before submitting your declaration.');
      }
      if (dto.regimeChosen !== undefined && dto.regimeChosen !== existing.regimeChosen) {
        throw new BadRequestException(
          'The regime you picked is not saved yet. Save it first, then submit your declaration.',
        );
      }
      if (existing.status !== TaxDeclarationStatus.DRAFT) {
        throw new ConflictException(
          `Your declaration for ${taxYearLabel(dto.financialYear)} has already been submitted.`,
        );
      }
    }

    await this.assertWithinLimits(dto, existing?.regimeChosen, employeeId, organizationId);

    // Switching regime follows its own rules (once a year after payroll has started, a company cut-off month, HR can
    // always do it); it is checked for every own edit, submitted or not.
    let usesRegimeChange = false;
    if (
      isOwnDeclaration &&
      dto.regimeChosen !== undefined &&
      dto.regimeChosen !== (existing?.regimeChosen ?? TaxRegime.NEW)
    ) {
      const decision = decideRegimeChange({
        ...(await this.regimeContext(
          employeeId,
          dto.financialYear,
          existing?.regimeChosen ?? TaxRegime.NEW,
          existing?.regimeChangeCount ?? 0,
          organizationId,
        )),
        requested: dto.regimeChosen,
        // An Admin changes their own regime freely, like HR does for others.
        byHr: isAdmin,
      });
      if (!decision.ok) throw new BadRequestException(decision.reason);
      usesRegimeChange = decision.usesChange;
    }

    // The one status transition an employee can make on their own
    // declaration — DRAFT -> SUBMITTED via `submit`, never any other value
    // (that's still `dto.status`, still stripped for isOwnDeclaration).
    const status = isOwnDeclaration
      ? dto.submit
        ? TaxDeclarationStatus.SUBMITTED
        : undefined
      : dto.status;

    // Only this organisation's own uploaded files can be attached as proofs.
    if (dto.proofs?.some((p) => !isKeyAllowedForOrg(organizationId, p.fileUrl))) {
      throw new BadRequestException('A proof file is not a valid upload.');
    }
    const priorProofs = proofList(existing?.proofs);
    const data = {
      ...(dto.proofs !== undefined && {
        proofs: dto.proofs.map((p) => ({
          section: p.section,
          fileUrl: p.fileUrl,
          fileName: p.fileName.trim(),
          // Kept from the earlier save when the same file is sent back; new uploads are stamped now.
          uploadedAt:
            priorProofs.find((q) => q.fileUrl === p.fileUrl)?.uploadedAt ??
            new Date().toISOString(),
        })) as unknown as Prisma.InputJsonValue,
      }),
      ...(dto.regimeChosen !== undefined && { regimeChosen: dto.regimeChosen, regimeConfirmed: true }),
      ...(usesRegimeChange && {
        regimeChangeCount: (existing?.regimeChangeCount ?? 0) + 1,
        regimeChangedAt: new Date(),
      }),
      ...(dto.section80C !== undefined && { section80C: dto.section80C }),
      ...(dto.section80CCD1B !== undefined && {
        section80CCD1B: dto.section80CCD1B,
      }),
      ...(dto.section80CCD2 !== undefined && {
        section80CCD2: dto.section80CCD2,
      }),
      ...(dto.section80D !== undefined && { section80D: dto.section80D }),
      ...(dto.section80E !== undefined && { section80E: dto.section80E }),
      ...(dto.section80G !== undefined && { section80G: dto.section80G }),
      ...(dto.otherDeductions !== undefined && {
        otherDeductions: dto.otherDeductions,
      }),
      ...(dto.hraRentPaidAnnual !== undefined && {
        hraRentPaidAnnual: dto.hraRentPaidAnnual,
      }),
      // A chosen city decides "metro"; the bare flag is only honoured from older clients that do not send a city.
      ...(dto.hraCity !== undefined
        ? {
            hraCity: dto.hraCity,
            isMetroCity: isMetroCity(dto.hraCity, dto.financialYear),
          }
        : dto.isMetroCity !== undefined
          ? // A bare flag says nothing about which city, so a previously chosen city is cleared rather than left
            // contradicting it.
            { isMetroCity: dto.isMetroCity, hraCity: '' }
          : {}),
      ...(dto.ltaClaimed !== undefined && { ltaClaimed: dto.ltaClaimed }),
      ...(dto.previousEmployerIncome !== undefined && {
        previousEmployerIncome: dto.previousEmployerIncome,
      }),
      ...(dto.previousEmployerTDS !== undefined && {
        previousEmployerTDS: dto.previousEmployerTDS,
      }),
      ...(dto.otherIncome !== undefined && { otherIncome: dto.otherIncome }),
      ...(dto.homeLoanInterest !== undefined && {
        homeLoanInterest: dto.homeLoanInterest,
      }),
      ...(dto.section80TTA !== undefined && { section80TTA: dto.section80TTA }),
      // Relief u/s 89 reduces the employee's tax — only HR/Admin (acting on someone else's declaration, from the
      // Form 10E they computed) may set it.
      ...(!isOwnDeclaration &&
        dto.section89Relief !== undefined && {
          section89Relief: dto.section89Relief,
        }),
      ...(status !== undefined && { status }),
    };

    let declaration: EmployeeTaxDeclaration;
    if (existing) {
      const { count } = await this.scopedPrisma.employeeTaxDeclaration.updateMany({
        // A submission re-checks, as it writes, that the declaration is still a draft on the same regime: of two sent at
        // once (a double tap, a retry) only one goes through and is recorded.
        where: {
          id: existing.id,
          organizationId,
          ...(submitting && { status: TaxDeclarationStatus.DRAFT, regimeChosen: existing.regimeChosen }),
        },
        data,
      });
      if (submitting && count === 0) {
        throw new ConflictException(
          'Your declaration changed while it was being submitted. Reload it and check before trying again.',
        );
      }
      declaration =
        await this.scopedPrisma.employeeTaxDeclaration.findFirstOrThrow({
          where: { id: existing.id, organizationId },
        });
    } else {
      try {
        declaration = await this.scopedPrisma.employeeTaxDeclaration.create({
          data: {
            organizationId,
            employeeId,
            financialYear: dto.financialYear,
            ...data,
          },
        });
      } catch (err) {
        // Two first saves at once: the other one created the year's declaration.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          throw new ConflictException('This declaration was just saved by another request. Reload it and try again.');
        }
        throw err;
      }
    }

    // TDS follows the declaration (regime, deductions, HRA, relief): a payroll already calculated for this year, not yet
    // locked, used the old one and has to be recalculated before it is signed off.
    // Proof files never change the tax figure, so uploading or removing one alone must not send an approved run back.
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const taxFigureChanged =
      !existing ||
      Object.keys(data).some(
        (k) =>
          k !== 'proofs' &&
          !same((existing as Record<string, unknown>)[k], (declaration as Record<string, unknown>)[k]),
      );
    if (taxFigureChanged) {
      await markPayrollStaleForFinancialYear(this.scopedPrisma, organizationId, dto.financialYear, { employeeId });
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: existing ? 'TAX_DECLARATION_UPDATED' : 'TAX_DECLARATION_CREATED',
      module: 'PAYROLL',
      organizationId,
      targetId: declaration.id,
      details: {
        employeeId,
        financialYear: dto.financialYear,
        status,
        // What actually changed (old -> new): regime, amounts and status all move TDS, so an auditor must be able
        // to see who changed which figure.
        changes: existing
          ? Object.fromEntries(
              Object.keys(data)
                .filter(
                  (k) =>
                    (existing as Record<string, unknown>)[k] !==
                    (declaration as Record<string, unknown>)[k],
                )
                .map((k) => [
                  k,
                  {
                    from: (existing as Record<string, unknown>)[k],
                    to: (declaration as Record<string, unknown>)[k],
                  },
                ]),
            )
          : undefined,
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId,
      eventKey: 'TAX_DECLARATION_UPDATED',
      performedById: actor.id,
      description: `Tax declaration for ${taxYearLabel(dto.financialYear)} ${existing ? 'updated' : 'created'}.`,
    });

    if (!isOwnDeclaration && status === TaxDeclarationStatus.VERIFIED) {
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: employeeId, organizationId },
      });
      if (employee) {
        const title = 'Tax Declaration Verified';
        const message = `Your tax declaration for ${taxYearLabel(dto.financialYear)} has been verified.`;
        await this.notificationsService.create({
          organizationId,
          userId: employee.id,
          title,
          message,
          category: NotificationCategory.GENERAL,
        });
        const rendered = await this.emailTemplatesService.renderOccasion(
          organizationId,
          'TAX_DECLARATION_VERIFIED',
          { employeeName: employee.name, financialYear: dto.financialYear, taxYearLabel: taxYearLabel(dto.financialYear) },
          { subject: title, html: message },
        );
        // Fire-and-forget — the verification has already committed.
        void this.emailService.send({
          organizationId,
          to: employee.email,
          subject: rendered.subject,
          html: rendered.html,
        });
      }
    }

    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId }, undefined).catch(() => 0);
    return withSignedProofs(declaration, organizationId);
  }

  // The age- and regime-dependent limits, on the amounts being saved. The date of birth is read only when an amount is high
  // enough for it to matter.
  private async assertWithinLimits(
    dto: { financialYear: string; regimeChosen?: TaxRegime; section80D?: number; homeLoanInterest?: number; section80TTA?: number },
    savedRegime: TaxRegime | undefined,
    employeeId: string,
    organizationId: string,
  ) {
    const isOld = (dto.regimeChosen ?? savedRegime ?? TaxRegime.NEW) === TaxRegime.OLD;
    // Amounts within the strictest limits pass whatever the age.
    if (declarationLimitErrors(dto, isOld, 0).length === 0) return;
    const person = await this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
      select: { personalData: true },
    });
    const errors = declarationLimitErrors(dto, isOld, ageOnFYEnd(employeeDob(person?.personalData), dto.financialYear));
    if (errors.length > 0) throw new BadRequestException(errors.join(' '));
  }

  // HR / Admin set the regime for one employee or many (a bulk change at the start of a year, or a correction). It never
  // uses up the employee's own change, works whatever the company's employee settings and cut-off, and is audited with
  // the reason. The employee's figures are untouched; payroll picks the regime up from the next run and spreads the
  // difference over the months left.
  async setRegimeForEmployees(
    dto: {
      employeeIds: string[];
      financialYear: string;
      regime: TaxRegime;
      reason: string;
    },
    actor: Actor,
    organizationId: string,
  ) {
    if (actor.role !== Role.ADMIN && actor.role !== Role.HR) {
      throw new ForbiddenException('Only HR or an Admin can set a tax regime.');
    }
    const ids = [...new Set(dto.employeeIds)];
    const employees = await this.scopedPrisma.user.findMany({
      where: { organizationId, id: { in: ids } },
      select: { id: true, name: true },
    });
    const known = new Map(employees.map((e) => [e.id, e.name]));
    const changed: string[] = [];
    const unchanged: string[] = [];
    const notFound = ids.filter((id) => !known.has(id));
    for (const employeeId of ids.filter((id) => known.has(id))) {
      const existing = await this.scopedPrisma.employeeTaxDeclaration.findFirst(
        {
          where: {
            organizationId,
            employeeId,
            financialYear: dto.financialYear,
          },
        },
      );
      if ((existing?.regimeChosen ?? TaxRegime.NEW) === dto.regime) {
        // Nothing changes for tax, but from now on it counts as chosen.
        if (existing && !existing.regimeConfirmed) {
          await this.scopedPrisma.employeeTaxDeclaration.updateMany({
            where: { id: existing.id, organizationId },
            data: { regimeConfirmed: true },
          });
        } else if (!existing) {
          await this.scopedPrisma.employeeTaxDeclaration.create({
            data: { organizationId, employeeId, financialYear: dto.financialYear, regimeChosen: dto.regime, regimeConfirmed: true },
          });
        }
        unchanged.push(known.get(employeeId)!);
        continue;
      }
      if (existing) {
        await this.scopedPrisma.employeeTaxDeclaration.updateMany({
          where: { id: existing.id, organizationId },
          data: { regimeChosen: dto.regime, regimeConfirmed: true },
        });
      } else {
        await this.scopedPrisma.employeeTaxDeclaration.create({
          data: {
            organizationId,
            employeeId,
            financialYear: dto.financialYear,
            regimeChosen: dto.regime,
            regimeConfirmed: true,
          },
        });
      }
      await markPayrollStaleForFinancialYear(this.scopedPrisma, organizationId, dto.financialYear, { employeeId });
      await this.auditLogService.log({
        actorId: actor.id,
        action: 'TAX_REGIME_SET_BY_HR',
        module: 'PAYROLL',
        organizationId,
        targetId: employeeId,
        details: {
          employeeId,
          financialYear: dto.financialYear,
          from: existing?.regimeChosen ?? TaxRegime.NEW,
          to: dto.regime,
          reason: dto.reason,
        },
      });
      await this.timelineService.logEvent({
        organizationId,
        employeeId,
        eventKey: 'TAX_DECLARATION_UPDATED',
        performedById: actor.id,
        description: `Tax regime for ${taxYearLabel(dto.financialYear)} set to ${dto.regime === TaxRegime.OLD ? 'Old' : 'New'} by HR.`,
      });
      changed.push(known.get(employeeId)!);
    }
    // A regime change alters TDS: their open payroll runs must be recalculated.
    for (const id of dto.employeeIds) await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId: id }).catch(() => 0);
    return { changed, unchanged, notFound };
  }
}
