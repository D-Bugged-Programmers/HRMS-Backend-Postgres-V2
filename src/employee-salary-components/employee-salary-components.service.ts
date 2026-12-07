// Purpose: Manages an employee's individual salary-component structure as a revision history over time.
// Responsibilities: Owns applyRevision() (close-out-then-insert, never mutates an existing row's value
// fields) shared by setComponentValue and bulkSetStructure; exposes getCurrentMonthlyValue() for other
// modules (e.g. Leave Encashment) to resolve one component's live monthly value without a full payroll run.
// Important: getCurrentMonthlyValue() resolves formula/percentage dependencies recursively via
// extractDependencies/resolveComponentValue, so component definitions can reference each other by code.
import { markOpenPayrollStale, payrollMonthOf } from '../payroll/payroll-period-guard';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  EmployeeSalaryComponent,
  NotificationCategory,
  PayrollRunStatus,
  Prisma,
  Role,
  SalaryComponent,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { SetComponentValueDto } from './dto/set-component-value.dto';
import { BulkSetStructureDto } from './dto/bulk-set-structure.dto';
import { EditRevisionDto } from './dto/edit-revision.dto';
import { MoveRevisionsDto } from './dto/move-revisions.dto';
import {
  dayAfter,
  dayBefore,
  localDateStr,
  resolveCurrentRows,
  summarizeStructure,
  synthesizeMissingRows,
} from './salary-structure-math';
import { effectiveWorkLocation } from '../common/effective-work-location';
import { employeeCityClass, withCityHra } from './city-hra';
import { defaultHraPercent } from '../common/hra-cities';
import {
  extractDependencies,
  resolveComponentValue,
} from './component-value-resolution';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { NotificationsService } from '../notifications/notifications.service';
import { LettersService } from '../letters/letters.service';
import { handleEventLetter } from '../letters/auto-letter';
import { Logger } from '@nestjs/common';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { SalaryStructurePdfService } from './salary-structure-pdf.service';
import { assessStructure } from './salary-structure-status';

import { dmyText } from '../payroll/format-date';
import { EMPLOYEE_ORDER_BY } from '../common/employee-order';
// A stored effective date as YYYY-MM-DD, whether the column hands back a string or a Date.
const dateOnly = (v: Date | string): string =>
  typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10);

@Injectable()
export class EmployeeSalaryComponentsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly auditLogService: AuditLogService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly salaryStructurePdf: SalaryStructurePdfService,
    private readonly lettersService: LettersService,
  ) {}

  private readonly letterLogger = new Logger('EventLetter');

  // Tells the employee their salary structure was revised: an in-app notification (and phone push), and an email with
  // their Salary Structure document attached - the document carries the details, so the email itself states no
  // amounts and none are put in the notification. Skipped when the person revised their own salary (an Admin can) or when the
  // organisation switched it off (orgPayrollAttendancePrefs.notifySalaryRevision === false). Best-effort: the revision
  // is already saved, so a problem here (no active letter template, no email on file...) is swallowed and never
  // fails the caller.
  private async notifyRevision(
    employeeId: string,
    actorId: string,
    organizationId: string,
    effectiveFrom: string,
  ): Promise<void> {
    // The increment letter follows a revision: HR is told it is ready to review, or it is emailed, per the company's choice.
    await handleEventLetter({ letters: this.lettersService, logger: this.letterLogger, prisma: this.scopedPrisma }, { employeeId, key: 'incrementLetter', actorId, organizationId });
    try {
      if (employeeId === actorId) return;
      const [org, employee] = await Promise.all([
        this.scopedPrisma.organization.findFirst({
          where: { id: organizationId },
          select: { orgPayrollAttendancePrefs: true },
        }),
        this.scopedPrisma.user.findFirst({
          where: { id: employeeId, organizationId },
          select: { isActive: true },
        }),
      ]);
      const prefs = (org?.orgPayrollAttendancePrefs ?? {}) as {
        notifySalaryRevision?: boolean;
      };
      if (prefs.notifySalaryRevision === false) return;
      if (!employee || !employee.isActive) return;

      const [y, m, d] = effectiveFrom.slice(0, 10).split('-');
      const effective = y && m && d ? `${d}-${m}-${y}` : effectiveFrom;
      await this.notificationsService.create({
        organizationId,
        userId: employeeId,
        title: 'Salary structure revised',
        message: `Your salary structure was revised, effective ${effective}. Your updated Salary Structure has been emailed to you; open My Salary Structure to see the details.`,
        category: NotificationCategory.PAYROLL,
      });
    } catch {
      // best-effort notice - the revision itself has already been saved
    }
    try {
      if (employeeId === actorId) return;
      const [org, employee] = await Promise.all([
        this.scopedPrisma.organization.findFirst({
          where: { id: organizationId },
          select: { orgPayrollAttendancePrefs: true },
        }),
        this.scopedPrisma.user.findFirst({
          where: { id: employeeId, organizationId },
          select: { name: true, email: true, isActive: true, brandId: true },
        }),
      ]);
      const prefs = (org?.orgPayrollAttendancePrefs ?? {}) as {
        notifySalaryRevision?: boolean;
      };
      if (prefs.notifySalaryRevision === false) return;
      if (!employee?.email || !employee.isActive) return;

      // The Salary Structure document as of the revision's effective date.
      const { buffer, filename } = await this.salaryStructurePdf.build(
        employeeId,
        organizationId,
        effectiveFrom,
      );
      const [y, m, d] = effectiveFrom.slice(0, 10).split('-');
      const variables = {
        employeeName: employee.name,
        effectiveFrom: y && m && d ? `${d}-${m}-${y}` : effectiveFrom,
      };
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'SALARY_REVISED',
        variables,
        this.emailTemplatesService.defaultFor('SALARY_REVISED', variables),
        { brandId: employee.brandId },
      );
      await this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
        attachments: [{ filename, content: buffer }],
      });
    } catch {
      // no structure to show, no email on file - nothing to send
    }
  }

  private async getOrgTimezone(organizationId: string): Promise<string> {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    return org?.timezone ?? 'Asia/Kolkata';
  }

  // One line per active employee for the directory: is a salary set up, and what is the CTC. HRA that has no line of its
  // own follows the work location, the same as everywhere else (see city-hra.ts).
  async listSalarySummaries(organizationId: string) {
    const asOf = localDateStr(await this.getOrgTimezone(organizationId));
    const [users, rows, components] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where: { organizationId, isActive: true },
        select: {
          id: true,
          workLocation: { select: { cityClass: true } },
          department: {
            select: { workLocation: { select: { cityClass: true } } },
          },
        },
      }),
      this.scopedPrisma.employeeSalaryComponent.findMany({
        where: { organizationId },
        include: {
          component: {
            select: {
              id: true,
              code: true,
              name: true,
              type: true,
              calcType: true,
              payFrequency: true,
              isEmployerContribution: true,
              displayOrder: true,
            },
          },
        },
      }),
      this.scopedPrisma.salaryComponent.findMany({
        where: { organizationId, isActive: true },
      }),
    ]);
    const rowsByEmployee = new Map<string, typeof rows>();
    for (const r of rows) {
      rowsByEmployee.set(r.employeeId, [
        ...(rowsByEmployee.get(r.employeeId) ?? []),
        r,
      ]);
    }
    return users.map((u) => {
      const own = (rowsByEmployee.get(u.id) ?? []).map((r) => ({
        ...r,
        componentRef: r.component,
      }));
      const current = resolveCurrentRows(own, asOf);
      if (!current.some((r) => r.isEnabled)) {
        return {
          employeeId: u.id,
          hasStructure: false,
          annualCtc: 0,
          fixedMonthly: 0,
          variableAnnual: 0,
        };
      }
      const cityClass = effectiveWorkLocation(u)?.cityClass ?? 'NON_METRO';
      const synthesized = synthesizeMissingRows(
        own,
        withCityHra(components, cityClass),
        asOf,
      );
      const summary = summarizeStructure([...current, ...synthesized]);
      return {
        employeeId: u.id,
        hasStructure: true,
        annualCtc: summary.annualCTC,
        fixedMonthly: summary.fixedMonthly,
        // Yearly lines whether labelled variable or one-time: both are paid on top of the monthly fixed pay.
        variableAnnual: summary.variableAnnual + summary.oneTimeAnnual,
      };
    });
  }

  async getStructure(
    employeeId: string,
    asOfParam: string | undefined,
    organizationId: string,
  ) {
    await this.assertEmployeeExists(employeeId, organizationId);
    const asOf =
      asOfParam ?? localDateStr(await this.getOrgTimezone(organizationId));

    const [rawRows, activeComponents] = await Promise.all([
      this.scopedPrisma.employeeSalaryComponent.findMany({
        where: { organizationId, employeeId },
        // Every field the frontend's buildBreakdown (EmployeeFullProfile.tsx)
        // actually reads off `componentRef` — type (is this even an
        // earning?), payFrequency (is this recurring-monthly vs
        // yearly/half-yearly/quarterly variable pay?), isEmployerContribution
        // (exclude from the employee-facing Earnings total), name. Missing
        // any of these silently mis-buckets the row: previously this only
        // selected {id, displayOrder}, so payFrequency always fell back to
        // 'MONTHLY' client-side and a YEARLY MANUAL component (e.g.
        // "Variable Pay") got summed straight into the monthly Fixed CTC
        // instead of routed to the Variable Pay bucket — see the "wrong
        // Monthly Amount" bug this fixes.
        include: {
          component: {
            select: {
              id: true,
              code: true,
              name: true,
              type: true,
              calcType: true,
              payFrequency: true,
              isEmployerContribution: true,
              displayOrder: true,
            },
          },
        },
      }),
      this.scopedPrisma.salaryComponent.findMany({
        where: { organizationId, isActive: true },
      }),
    ]);
    // Renamed here (not at the Prisma layer, which can only ever be called
    // `component` — it's the relation name) to match what buildBreakdown
    // reads on every row: `r.componentRef`.
    const rows = rawRows.map((r) => ({ ...r, componentRef: r.component }));

    const current = resolveCurrentRows(rows, asOf);
    const cityClass = await employeeCityClass(
      this.scopedPrisma,
      employeeId,
      organizationId,
    );
    const synthesized = synthesizeMissingRows(
      rows,
      withCityHra(activeComponents, cityClass),
      asOf,
    );

    const displayOrderByCode = new Map(
      activeComponents.map((c) => [c.code, c.displayOrder]),
    );
    const structure = [...current, ...synthesized].sort(
      (a, b) =>
        (displayOrderByCode.get(a.componentCode) ?? 0) -
        (displayOrderByCode.get(b.componentCode) ?? 0),
    );

    // Whether this is a configured structure at all (see salary-structure-status.ts). `structure` stays as it was: it also
    // carries the filled-in defaults the revision screen edits from.
    const assessment = assessStructure(
      current,
      synthesized,
      Object.fromEntries(activeComponents.map((c) => [c.code, c.name])),
    );
    // Nothing in force today, but a structure saved to start later.
    const startsOn =
      assessment.status === 'NOT_SET_UP'
        ? (rows.map((r) => r.effectiveFrom).filter((d) => d > asOf).sort()[0] ?? null)
        : null;

    // The HRA percentage of Basic that applies to this employee's city class - lets the revision history, which
    // rebuilds past batches in the browser, fill in HRA the same way.
    return {
      structure,
      hraDefaultPercent: defaultHraPercent(cityClass),
      ...assessment,
      annexureAvailable: assessment.status === 'READY',
      startsOn,
    };
  }

  async getHistory(
    employeeId: string,
    componentCode: string | undefined,
    organizationId: string,
  ) {
    await this.assertEmployeeExists(employeeId, organizationId);
    // Feeds the same frontend buildBreakdown() as getStructure — needs the
    // same full componentRef shape (see getStructure's comment) so a
    // historical Variable Pay/etc. row reconstructs into the right bucket
    // too, not just the current structure.
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: {
        organizationId,
        employeeId,
        ...(componentCode && { componentCode }),
      },
      include: {
        component: {
          select: {
            id: true,
            code: true,
            name: true,
            type: true,
            calcType: true,
            payFrequency: true,
            isEmployerContribution: true,
            displayOrder: true,
          },
        },
      },
      orderBy: [{ componentCode: 'asc' }, { effectiveFrom: 'desc' }],
    });
    return rows.map((r) => ({ ...r, componentRef: r.component }));
  }

  async setComponentValue(
    employeeId: string,
    dto: SetComponentValueDto,
    actorId: string,
    organizationId: string,
  ): Promise<EmployeeSalaryComponent> {
    await this.assertEmployeeExists(employeeId, organizationId);
    const component = await this.resolveComponentOrThrow(dto, organizationId);
    const row = await this.applyRevision(
      employeeId,
      component,
      dto,
      actorId,
      organizationId,
    );
    void this.notifyRevision(
      employeeId,
      actorId,
      organizationId,
      dateOnly(row.effectiveFrom),
    );
    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId }, payrollMonthOf(dto.effectiveFrom ?? new Date())).catch(() => 0);
    return row;
  }

  async bulkSetStructure(
    employeeId: string,
    dto: BulkSetStructureDto,
    actorId: string,
    organizationId: string,
  ) {
    await this.assertEmployeeExists(employeeId, organizationId);
    // Whether this is the employee's first salary structure (checked before anything is saved; see the warning below).
    const hadStructure =
      (await this.scopedPrisma.employeeSalaryComponent.count({
        where: { organizationId, employeeId },
      })) > 0;
    const created: EmployeeSalaryComponent[] = [];
    // Matches the fail-but-continue + per-row `failed` report convention
    // used by HolidaysService.bulkImport: an unrecognized componentId/code
    // used to be silently dropped (original release's "fault tolerance"), which
    // left the caller seeing a lower `count` than `lines.length` with no
    // indication why. Now every unresolved line is reported by name/index
    // instead of vanishing silently, while still not aborting the whole
    // batch over one bad line.
    const failed: {
      row: number;
      componentId?: string;
      componentCode?: string;
      error: string;
    }[] = [];

    for (const [i, line] of dto.lines.entries()) {
      const component = await this.resolveComponent(line, organizationId);
      if (!component) {
        failed.push({
          row: i + 1,
          componentId: line.componentId,
          componentCode: line.componentCode,
          error: line.componentId
            ? `Salary component not found: ${line.componentId}`
            : line.componentCode
              ? `Salary component not found: ${line.componentCode}`
              : 'Either componentId or componentCode is required',
        });
        continue;
      }
      try {
        const row = await this.applyRevision(
          employeeId,
          component,
          {
            ...line,
            effectiveFrom: dto.effectiveFrom,
            backdateForArrears:
              line.backdateForArrears ?? dto.backdateForArrears,
          },
          actorId,
          organizationId,
        );
        created.push(row);
      } catch (err) {
        // A revision rejected by the effectiveFrom guard is reported per row, like an unresolved component.
        if (!(err instanceof BadRequestException)) throw err;
        failed.push({
          row: i + 1,
          componentId: line.componentId,
          componentCode: line.componentCode,
          error: err.message,
        });
      }
    }

    // Every line refused: say so as an error (the caller used to get HTTP 201 and show "saved" for a change that
    // never happened). A partial success still returns the per-row `failed` report.
    if (created.length === 0 && failed.length > 0) {
      throw new BadRequestException(
        failed
          .map((f) => `${f.componentCode ?? 'row ' + f.row}: ${f.error}`)
          .join(' | '),
      );
    }

    // One notice for the whole revision, not one per line.
    if (created.length > 0) {
      void this.notifyRevision(
        employeeId,
        actorId,
        organizationId,
        dto.effectiveFrom ?? dateOnly(created[0].effectiveFrom),
      );
    }

    const warnings: string[] = [];
    if (created.length > 0) {
      const warning = await this.basicShareWarning(
        employeeId,
        dto.effectiveFrom,
        organizationId,
      );
      if (warning) warnings.push(warning);
    }
    // A first structure that starts after the joining date leaves the months in between with no salary: payroll for
    // them cannot be run. Fine when those months were paid outside the system (opening balances), so only a warning.
    if (created.length > 0 && !hadStructure && dto.effectiveFrom) {
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: employeeId, organizationId },
        select: { joiningDate: true },
      });
      const joined = employee?.joiningDate
        ? dateOnly(employee.joiningDate)
        : null;
      if (joined && dto.effectiveFrom > joined) {
        warnings.push(
          `The salary starts on ${dmyText(dto.effectiveFrom)}, after the joining date ${dmyText(joined)}: there is no salary for the days in between, so payroll cannot be run for them. If that is not meant, revise it again with ${dmyText(joined)} as the effective date.`,
        );
      }
    }

    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId }, undefined).catch(() => 0);
    return { count: created.length, rows: created, failed, warnings };
  }

  // The new Labour Code wants Basic + DA to be at least half of the total monthly pay. This never blocks a save (a
  // structure can be half-built while HR is still entering lines); it tells HR when the saved structure is below it.
  private async basicShareWarning(
    employeeId: string,
    asOfParam: string | undefined,
    organizationId: string,
  ): Promise<string | null> {
    const asOf =
      asOfParam ?? localDateStr(await this.getOrgTimezone(organizationId));
    const share = await this.basicShareFigures(
      employeeId,
      asOf,
      organizationId,
    );
    if (!share || share.belowHalf === false) return null;
    return `Basic + DA is ${share.percent}% of the monthly pay (₹${Math.round(share.wages)} of ₹${Math.round(share.gross)}). Under the new Labour Code it should be at least 50%, otherwise PF and gratuity are worked out on a higher wage than the structure shows.`;
  }

  // Basic + DA against the recurring monthly pay (yearly variable pay, one-month entries and overtime are not part of it).
  // The employee's gross monthly pay as of a date: every enabled, monthly, fixed earning (employer contributions, one-off
  // months and overtime excluded). 0 when they have no monthly pay. Used where a payout is "on gross salary" (leave encashment).
  async getCurrentMonthlyGross(employeeId: string, asOf: string, organizationId: string): Promise<number> {
    const figures = await this.basicShareFigures(employeeId, asOf, organizationId);
    return figures?.gross ?? 0;
  }

  // null when there is no monthly pay at all.
  private async basicShareFigures(
    employeeId: string,
    asOf: string,
    organizationId: string,
  ): Promise<{
    gross: number;
    wages: number;
    percent: number;
    belowHalf: boolean;
  } | null> {
    const { structure } = await this.getStructure(
      employeeId,
      asOf,
      organizationId,
    );
    const monthlyEarnings = structure.filter((r) => {
      const ref = r.componentRef as
        | {
            type: string;
            isEmployerContribution?: boolean;
            payFrequency?: string;
          }
        | null
        | undefined;
      return (
        ref &&
        ref.type === 'EARNING' &&
        !ref.isEmployerContribution &&
        ref.payFrequency === 'MONTHLY' &&
        r.isEnabled !== false &&
        !('applyOnlyForMonth' in r && r.applyOnlyForMonth) &&
        r.componentCode !== 'OVERTIME_PAY'
      );
    });
    let gross = 0;
    let wages = 0;
    for (const r of monthlyEarnings) {
      const value = await this.getCurrentMonthlyValue(
        employeeId,
        r.componentCode,
        asOf,
        organizationId,
      );
      gross += value;
      if (r.componentCode === 'BASIC' || r.componentCode === 'DA') {
        wages += value;
      }
    }
    if (gross <= 0) return null;
    return {
      gross,
      wages,
      percent: Math.round((wages / gross) * 1000) / 10,
      belowHalf: wages * 2 < gross - 0.005,
    };
  }

  // Every active employee on the payroll whose Basic + DA is under half of the monthly pay, for the Payroll screen and
  // for HR to correct before the Labour Code rule bites on PF and gratuity.
  async listBelowHalfBasic(organizationId: string) {
    const asOf = localDateStr(await this.getOrgTimezone(organizationId));
    const employees = await this.scopedPrisma.user.findMany({
      where: { organizationId, isActive: true, excludeFromPayroll: false },
      select: { id: true, name: true, employeeId: true },
      orderBy: EMPLOYEE_ORDER_BY,
    });
    const rows: {
      id: string;
      name: string;
      employeeId: string | null;
      gross: number;
      wages: number;
      percent: number;
    }[] = [];
    for (const e of employees) {
      const share = await this.basicShareFigures(e.id, asOf, organizationId);
      if (share?.belowHalf) {
        rows.push({
          id: e.id,
          name: e.name,
          employeeId: e.employeeId,
          gross: Math.round(share.gross),
          wages: Math.round(share.wages),
          percent: share.percent,
        });
      }
    }
    return { asOf, total: employees.length, employees: rows };
  }

  // Corrects one revision (every component row that starts on `effectiveFrom`) in place: amounts, note and, when
  // asked, the start date. The date can only move between the previous revision's start and this one's end, so the
  // history stays in order, and never into a month whose payroll is locked or paid.
  async editRevision(
    employeeId: string,
    dto: EditRevisionDto,
    actorId: string,
    organizationId: string,
  ) {
    await this.assertEmployeeExists(employeeId, organizationId);
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: { organizationId, employeeId, effectiveFrom: dto.effectiveFrom },
    });
    if (rows.length === 0) {
      throw new NotFoundException(
        `No salary revision starts on ${dmyText(dto.effectiveFrom)}.`,
      );
    }
    const oldFrom = dto.effectiveFrom;
    const newFrom = dto.newEffectiveFrom ?? oldFrom;
    const moved = newFrom !== oldFrom;
    const lines = new Map((dto.lines ?? []).map((l) => [l.componentCode, l]));
    // A line for a component the revision does not carry yet adds it to the revision (a fixed monthly / yearly amount).
    const addLines = [...lines.values()].filter(
      (l) => !rows.some((r) => r.componentCode === l.componentCode),
    );
    for (const l of addLines) {
      if (l.fixedAmount === undefined) {
        throw new BadRequestException(
          `${l.componentCode} is not part of the revision dated ${dmyText(oldFrom)}; give an amount to add it.`,
        );
      }
    }
    const addComponents = new Map<string, SalaryComponent>();
    // Earlier values of an added component that are still running on the revision's date: they end the day before it.
    const closing: EmployeeSalaryComponent[] = [];
    for (const l of addLines) {
      const component = await this.scopedPrisma.salaryComponent.findFirst({
        where: {
          organizationId,
          code: l.componentCode,
          isActive: true,
          isStatutory: false,
        },
      });
      if (!component) {
        throw new BadRequestException(
          `${l.componentCode} is not a salary component that can be added here.`,
        );
      }
      // One value per component per date. A value that started earlier and is still running is closed the day before
      // (this revision then sets the new value from its date, as a revision of that component would).
      const others = await this.scopedPrisma.employeeSalaryComponent.findMany({
        where: { organizationId, employeeId, componentCode: l.componentCode },
      });
      if (others.some((o) => o.effectiveFrom === newFrom)) {
        throw new BadRequestException(
          `${component.name} already has a value starting on ${dmyText(newFrom)}. Change it in the list above instead of adding it.`,
        );
      }
      for (const o of others) {
        if (
          o.effectiveFrom < newFrom &&
          (o.effectiveTo === null || o.effectiveTo >= newFrom)
        ) {
          closing.push(o);
        }
      }
      addComponents.set(l.componentCode, component);
    }

    const previous = new Map<string, EmployeeSalaryComponent>();
    if (moved) {
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: employeeId, organizationId },
        select: { joiningDate: true },
      });
      const joined = employee?.joiningDate
        ? dateOnly(employee.joiningDate)
        : null;
      for (const row of rows) {
        const prev = await this.scopedPrisma.employeeSalaryComponent.findFirst({
          where: {
            organizationId,
            employeeId,
            componentCode: row.componentCode,
            effectiveTo: dayBefore(oldFrom),
          },
        });
        if (prev) {
          previous.set(row.componentCode, prev);
          if (newFrom <= prev.effectiveFrom) {
            throw new BadRequestException(
              `The revision cannot start on or before the earlier one (${dmyText(prev.effectiveFrom)}) for ${row.componentCode}.`,
            );
          }
        } else if (joined && newFrom < joined) {
          throw new BadRequestException(
            `The first salary can start no earlier than the joining date (${dmyText(joined)}).`,
          );
        }
        if (row.effectiveTo && newFrom > row.effectiveTo) {
          throw new BadRequestException(
            `The revision cannot start after it ends (${dmyText(row.effectiveTo)}) for ${row.componentCode}.`,
          );
        }
      }
    }
    await this.assertNoFinalizedPayrollFrom(
      employeeId,
      moved && newFrom < oldFrom ? newFrom : oldFrom,
      organizationId,
    );

    try {
      await this.scopedPrisma.$transaction(async (tx) => {
        for (const row of rows) {
          const line = lines.get(row.componentCode);
          await tx.employeeSalaryComponent.updateMany({
            where: { id: row.id, organizationId },
            data: {
              ...(line?.fixedAmount !== undefined && {
                fixedAmount: line.fixedAmount,
              }),
              ...(line?.percentageValue !== undefined && {
                percentageValue: line.percentageValue,
              }),
              ...(line?.amountBasis && { amountBasis: line.amountBasis }),
              ...(line?.isEnabled !== undefined && {
                isEnabled: line.isEnabled,
              }),
              ...(dto.revisionNote !== undefined && {
                revisionNote: dto.revisionNote,
              }),
              ...(moved && { effectiveFrom: newFrom }),
            },
          });
          const prev = previous.get(row.componentCode);
          if (moved && prev) {
            await tx.employeeSalaryComponent.updateMany({
              where: { id: prev.id, organizationId },
              data: { effectiveTo: dayBefore(newFrom) },
            });
          }
        }
        for (const o of closing) {
          await tx.employeeSalaryComponent.updateMany({
            where: { id: o.id, organizationId },
            data: { effectiveTo: dayBefore(newFrom) },
          });
        }
        for (const l of addLines) {
          const component = addComponents.get(l.componentCode) as SalaryComponent;
          // Ends the day before the component's next value, if it has a later one; otherwise it keeps running.
          const later = await tx.employeeSalaryComponent.findMany({
            where: {
              organizationId,
              employeeId,
              componentCode: l.componentCode,
              effectiveFrom: { gt: newFrom },
            },
            orderBy: { effectiveFrom: 'asc' },
            take: 1,
          });
          await tx.employeeSalaryComponent.create({
            data: {
              organizationId,
              employeeId,
              componentId: component.id,
              componentCode: component.code,
              valueType: 'FIXED',
              fixedAmount: l.fixedAmount as number,
              amountBasis: l.amountBasis ?? 'MONTHLY',
              isEnabled: l.isEnabled ?? true,
              revisionNote: dto.revisionNote ?? '',
              effectiveFrom: newFrom,
              effectiveTo: later[0] ? dayBefore(later[0].effectiveFrom) : null,
              createdById: actorId,
            },
          });
        }
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new BadRequestException(
          `A revision already starts on ${dmyText(newFrom)}.`,
        );
      }
      throw err;
    }

    await this.auditLogService.log({
      actorId,
      action: 'EMPLOYEE_SALARY_REVISION_EDITED',
      module: 'PAYROLL',
      organizationId,
      targetId: employeeId,
      details: {
        effectiveFrom: oldFrom,
        newEffectiveFrom: moved ? newFrom : undefined,
        selfRevision: actorId === employeeId,
        components: [...lines.keys()],
      },
    });
    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId }, undefined).catch(() => 0);
    return {
      effectiveFrom: newFrom,
      updated: rows.length,
      added: addLines.length,
    };
  }

  // Distinct start dates, after the 1st of `month` (YYYY-MM), of revisions that replaced an earlier salary, with the
  // number of employees each affects. A first-ever salary starting on a joining date is not a revision.
  async listMidMonthRevisions(month: string, organizationId: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month ?? '')) {
      throw new BadRequestException('month must be YYYY-MM.');
    }
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: {
        organizationId,
        effectiveFrom: { gt: `${month}-01`, lte: `${month}-31` },
        employee: { isActive: true },
      },
      select: { employeeId: true, componentCode: true, effectiveFrom: true },
    });
    const prior = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: {
        organizationId,
        effectiveTo: { gte: `${month}-01`, lt: `${month}-31` },
        employeeId: { in: [...new Set(rows.map((r) => r.employeeId))] },
      },
      select: { employeeId: true, componentCode: true, effectiveTo: true },
    });
    const replaced = new Set(
      prior.map(
        (p) =>
          `${p.employeeId}|${p.componentCode}|${dayAfter(p.effectiveTo as string)}`,
      ),
    );
    const byDate = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!replaced.has(`${r.employeeId}|${r.componentCode}|${r.effectiveFrom}`)) continue;
      byDate.set(r.effectiveFrom, (byDate.get(r.effectiveFrom) ?? new Set()).add(r.employeeId));
    }
    return [...byDate.entries()]
      .map(([date, ids]) => ({ date, employees: ids.size }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  // Moves every employee's revision starting on dto.effectiveFrom to dto.newEffectiveFrom, one employee at a time
  // through editRevision (so every check applies: order of revisions, joining date, locked/paid payroll, audit,
  // open payroll marked stale). Employees that cannot be moved are listed with the reason; the rest are done.
  async moveRevisions(
    dto: MoveRevisionsDto,
    caller: { id: string; role: Role; organizationId: string },
  ) {
    if (dto.newEffectiveFrom === dto.effectiveFrom) {
      throw new BadRequestException('Pick a different date to move to.');
    }
    const organizationId = caller.organizationId;
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: { organizationId, effectiveFrom: dto.effectiveFrom },
      select: { employeeId: true },
      distinct: ['employeeId'],
    });
    const moved: string[] = [];
    const failed: { employeeId: string; reason: string }[] = [];
    for (const { employeeId } of rows) {
      if (employeeId === caller.id && caller.role !== Role.ADMIN) {
        failed.push({ employeeId, reason: 'You cannot change your own salary structure.' });
        continue;
      }
      try {
        await this.editRevision(
          employeeId,
          { effectiveFrom: dto.effectiveFrom, newEffectiveFrom: dto.newEffectiveFrom },
          caller.id,
          organizationId,
        );
        moved.push(employeeId);
      } catch (err) {
        failed.push({
          employeeId,
          reason: err instanceof Error ? err.message : 'Could not be moved.',
        });
      }
    }
    return { moved: moved.length, failed };
  }

  // Removes one revision (every component row that starts on `effectiveFrom`). The revision before it is reopened
  // up to where this one ended, so the earlier salary applies again. The first salary cannot be deleted (the
  // employee would be left with none), and nothing in a locked or paid month can be.
  async deleteRevision(
    employeeId: string,
    effectiveFrom: string,
    actorId: string,
    organizationId: string,
  ) {
    await this.assertEmployeeExists(employeeId, organizationId);
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: { organizationId, employeeId, effectiveFrom },
    });
    if (rows.length === 0) {
      throw new NotFoundException(
        `No salary revision starts on ${dmyText(effectiveFrom)}.`,
      );
    }
    const previous = new Map<string, EmployeeSalaryComponent>();
    for (const row of rows) {
      const prev = await this.scopedPrisma.employeeSalaryComponent.findFirst({
        where: {
          organizationId,
          employeeId,
          componentCode: row.componentCode,
          effectiveTo: dayBefore(effectiveFrom),
        },
      });
      if (prev) previous.set(row.componentCode, prev);
    }
    if (previous.size === 0) {
      throw new BadRequestException(
        'The first salary cannot be deleted. Edit it instead.',
      );
    }
    await this.assertNoFinalizedPayrollFrom(
      employeeId,
      effectiveFrom,
      organizationId,
    );
    await this.scopedPrisma.$transaction(async (tx) => {
      await tx.employeeSalaryComponent.deleteMany({
        where: { id: { in: rows.map((r) => r.id) }, organizationId },
      });
      for (const row of rows) {
        const prev = previous.get(row.componentCode);
        if (prev) {
          await tx.employeeSalaryComponent.updateMany({
            where: { id: prev.id, organizationId },
            data: { effectiveTo: row.effectiveTo },
          });
        }
      }
    });
    await this.auditLogService.log({
      actorId,
      action: 'EMPLOYEE_SALARY_REVISION_DELETED',
      module: 'PAYROLL',
      organizationId,
      targetId: employeeId,
      details: {
        effectiveFrom,
        selfRevision: actorId === employeeId,
        components: rows.map((r) => r.componentCode),
      },
    });
    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId }, payrollMonthOf(effectiveFrom)).catch(() => 0);
    return { deleted: rows.length };
  }

  // Shared revision logic — close out the current open row (effectiveTo
  // only, never mutating value fields), then insert a brand-new row. Used
  // by both setComponentValue and bulkSetStructure so the two entry
  // points can't drift apart (the original release duplicated this inline in
  // both controllers).
  private async applyRevision(
    employeeId: string,
    component: SalaryComponent,
    dto: SetComponentValueDto,
    actorId: string,
    organizationId: string,
  ): Promise<EmployeeSalaryComponent> {
    // A one-month entry (arrears, bonus, incentive) covers exactly that calendar month.
    const onlyMonth = dto.applyOnlyForMonth;
    const monthStart = onlyMonth ? `${onlyMonth}-01` : undefined;
    const monthEnd = onlyMonth
      ? `${onlyMonth}-${String(
          new Date(
            Date.UTC(
              Number(onlyMonth.slice(0, 4)),
              Number(onlyMonth.slice(5, 7)),
              0,
            ),
          ).getUTCDate(),
        ).padStart(2, '0')}`
      : undefined;
    if (
      onlyMonth &&
      dto.effectiveFrom &&
      (dto.effectiveFrom < (monthStart as string) ||
        dto.effectiveFrom > (monthEnd as string))
    ) {
      throw new BadRequestException(
        `effectiveFrom ${dmyText(dto.effectiveFrom)} is outside ${onlyMonth}; leave it out for a one-month entry.`,
      );
    }
    const from =
      dto.effectiveFrom ??
      monthStart ??
      localDateStr(await this.getOrgTimezone(organizationId));

    const current = await this.scopedPrisma.employeeSalaryComponent.findFirst({
      where: {
        organizationId,
        employeeId,
        componentCode: component.code,
        effectiveTo: null,
      },
    });
    if (onlyMonth) {
      if (current) {
        throw new BadRequestException(
          `${component.code} is already a running entry for this employee. Stop or edit that entry instead of adding a one-month one.`,
        );
      }
      if (dto.backdateForArrears !== true) {
        await this.assertNoFinalizedPayrollFrom(
          employeeId,
          from,
          organizationId,
        );
      }
      const values = {
        valueType: dto.valueType ?? component.calcType,
        fixedAmount: dto.fixedAmount ?? null,
        percentageValue: dto.percentageValue ?? null,
        percentageOf: dto.percentageOf ?? null,
        formula: dto.formula ?? null,
        amountBasis: dto.amountBasis ?? 'MONTHLY',
        isEnabled: dto.isEnabled ?? true,
        revisionNote: dto.revisionNote ?? '',
      };
      // The same month entered twice corrects the earlier entry rather than adding a second one.
      const sameMonth =
        await this.scopedPrisma.employeeSalaryComponent.findFirst({
          where: {
            organizationId,
            employeeId,
            componentCode: component.code,
            effectiveFrom: monthStart,
            effectiveTo: monthEnd,
          },
        });
      const saved = sameMonth
        ? await this.scopedPrisma.$transaction(async (tx) => {
            await tx.employeeSalaryComponent.updateMany({
              where: { id: sameMonth.id, organizationId },
              data: values,
            });
            return tx.employeeSalaryComponent.findFirstOrThrow({
              where: { id: sameMonth.id, organizationId },
            });
          })
        : await this.scopedPrisma.employeeSalaryComponent.create({
            data: {
              organizationId,
              employeeId,
              componentId: component.id,
              componentCode: component.code,
              ...values,
              effectiveFrom: monthStart as string,
              effectiveTo: monthEnd as string,
              createdById: actorId,
            },
          });
      await this.auditLogService.log({
        actorId,
        action: 'EMPLOYEE_SALARY_COMPONENT_SET',
        module: 'PAYROLL',
        organizationId,
        targetId: employeeId,
        details: {
          employeeId,
          componentCode: component.code,
          oneMonthOnly: onlyMonth,
          after: {
            ...values,
            effectiveFrom: monthStart,
            effectiveTo: monthEnd,
          },
        },
      });
      return saved;
    }

    // A revision starts after the row it closes out. On the SAME day it corrects that row in place (a salary entered
    // by mistake can be fixed straight away, without waiting a day); a date before it would corrupt the history, so
    // that is refused - except for the very first salary, whose start can be moved earlier (down to the joining date)
    // when it was entered too late and left the first months with none. Either way a month that is already paid is
    // never touched.
    let moveFirstStart = false;
    if (current && from < current.effectiveFrom) {
      const earlier = await this.scopedPrisma.employeeSalaryComponent.count({
        where: {
          organizationId,
          employeeId,
          componentCode: component.code,
          effectiveFrom: { lt: current.effectiveFrom },
        },
      });
      if (earlier > 0) {
        throw new BadRequestException(
          `The new salary cannot start before the current one (${dmyText(current.effectiveFrom)}) for ${component.code}. Use ${dmyText(current.effectiveFrom)} to correct it, or a later date to revise it.`,
        );
      }
      // Moved earlier, but not before they joined.
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: employeeId, organizationId },
        select: { joiningDate: true },
      });
      const joined = employee?.joiningDate
        ? dateOnly(employee.joiningDate)
        : null;
      if (joined && from < joined) {
        throw new BadRequestException(
          `The first salary can be moved earlier only down to the joining date (${dmyText(joined)}).`,
        );
      }
      moveFirstStart = true;
    }
    // A deliberate backdated revision (to be paid as arrears) is allowed to start inside paid months; the locked
    // payslips are left alone and the difference is paid via PayrollService.createArrears.
    if (dto.backdateForArrears !== true) {
      await this.assertNoFinalizedPayrollFrom(employeeId, from, organizationId);
    }
    const sameDay =
      !!current && (from === current.effectiveFrom || moveFirstStart);

    const values = {
      valueType: dto.valueType ?? component.calcType,
      fixedAmount: dto.fixedAmount ?? null,
      percentageValue: dto.percentageValue ?? null,
      percentageOf: dto.percentageOf ?? null,
      formula: dto.formula ?? null,
      amountBasis: dto.amountBasis ?? 'MONTHLY',
      isEnabled: dto.isEnabled ?? true,
      revisionNote: dto.revisionNote ?? '',
    };
    // Close-out and insert are one atomic step: a failure between them used to leave the old row closed with no
    // successor (the component silently disappearing from the structure), and a double submit could leave two
    // open rows. A partial unique index on the open row backs this up at the database level.
    let created: EmployeeSalaryComponent;
    try {
      created = await this.scopedPrisma.$transaction(async (tx) => {
        if (current && !sameDay) {
          await tx.employeeSalaryComponent.updateMany({
            where: { id: current.id, organizationId, effectiveTo: null },
            data: { effectiveTo: dayBefore(from) },
          });
        }
        if (sameDay && current) {
          await tx.employeeSalaryComponent.updateMany({
            where: { id: current.id, organizationId },
            data: moveFirstStart ? { ...values, effectiveFrom: from } : values,
          });
          return tx.employeeSalaryComponent.findFirstOrThrow({
            where: { id: current.id, organizationId },
          });
        }
        return tx.employeeSalaryComponent.create({
          data: {
            organizationId,
            employeeId,
            componentId: component.id,
            componentCode: component.code,
            ...values,
            effectiveFrom: from,
            effectiveTo: null,
            createdById: actorId,
          },
        });
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new BadRequestException(
          `${component.code} was just revised by someone else - reload and try again.`,
        );
      }
      throw err;
    }

    // A compensation change — same sensitivity class as EMPLOYEE_UPDATED's
    // role/department/isActive transitions (see EmployeesService.update),
    // which do get an AuditLog row; this sibling write path (the org's
    // salary-*component-definition* CRUD in SalaryComponentsService already
    // logs SALARY_COMPONENT_*) was silently exempt. before/after mirrors
    // that convention so a pay-rate change is traceable the same way.
    await this.auditLogService.log({
      actorId,
      action: 'EMPLOYEE_SALARY_COMPONENT_SET',
      module: 'PAYROLL',
      organizationId,
      targetId: employeeId,
      details: {
        componentCode: component.code,
        effectiveFrom: from,
        // An Admin revising their own pay - flagged so it stands out in the audit trail.
        selfRevision: actorId === employeeId,
        before: current
          ? {
              fixedAmount: current.fixedAmount,
              percentageValue: current.percentageValue,
              percentageOf: current.percentageOf,
              formula: current.formula,
              isEnabled: current.isEnabled,
            }
          : null,
        after: {
          fixedAmount: created.fixedAmount,
          percentageValue: created.percentageValue,
          percentageOf: created.percentageOf,
          formula: created.formula,
          isEnabled: created.isEnabled,
        },
      },
    });

    // One SALARY_REVISION timeline event per applied revision. Amounts stay out on purpose — the timeline
    // is visible to the employee; only the component code, effective date and HR's revision note are shown.
    await this.timelineService.logEvent({
      organizationId,
      employeeId,
      eventKey: 'SALARY_REVISION',
      performedById: actorId,
      description: component.name,
      remarks: dto.revisionNote ?? '',
      metadata: { componentCode: component.code, effectiveFrom: from },
    });

    return created;
  }

  // A revision effective in (or before) a month this employee has already
  // been paid for — a LOCKED or PAID regular payroll run — can never reach
  // that payslip (locked runs are not recalculated), so it used to be
  // accepted and then silently ignored for those months. Rejected instead:
  // unlock the run to redo it, or date the revision after it and pay any
  // difference as arrears.
  /** The reason a revision effective from this date is refused because that month's payroll is locked or paid, or null when it is allowed. */
  async finalizedPayrollConflict(employeeId: string, effectiveFrom: string, organizationId: string): Promise<string | null> {
    try {
      await this.assertNoFinalizedPayrollFrom(employeeId, effectiveFrom, organizationId);
      return null;
    } catch (err) {
      if (err instanceof BadRequestException) return err.message;
      throw err;
    }
  }

  private async assertNoFinalizedPayrollFrom(
    employeeId: string,
    effectiveFrom: string,
    organizationId: string,
  ) {
    const fromYear = Number(effectiveFrom.slice(0, 4));
    const fromMonth = Number(effectiveFrom.slice(5, 7));
    const finalized = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: [PayrollRunStatus.LOCKED, PayrollRunStatus.PAID] },
        OR: [
          { year: { gt: fromYear } },
          { year: fromYear, month: { gte: fromMonth } },
        ],
      },
      orderBy: [{ year: 'asc' }, { month: 'asc' }],
      select: { month: true, year: true, status: true },
    });
    if (finalized) {
      throw new BadRequestException(
        `Cannot apply a salary revision effective ${dmyText(effectiveFrom)}: this employee's ${finalized.month}/${finalized.year} payroll is already ${finalized.status.toLowerCase()}. Unlock that payroll run first, or choose an effective date after it and pay any difference as arrears, or send backdateForArrears to record a backdated revision and pay the difference through Arrears.`,
      );
    }
  }

  // Resolves an employee's current monthly value for a single component
  // code (e.g. 'BASIC'), reading from their live structure rather than a
  // full payroll run — ported from the original release's
  // getCurrentComponentMonthlyValue, used by Leave Encashment's rate
  // calculation and reused verbatim by Payroll core later.
  async getCurrentMonthlyValue(
    employeeId: string,
    code: string,
    asOf: string,
    organizationId: string,
  ): Promise<number> {
    const component = await this.scopedPrisma.salaryComponent.findFirst({
      where: { organizationId, code },
    });
    if (!component) return 0;

    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: { organizationId, employeeId },
    });
    const current = resolveCurrentRows(rows, asOf);
    const overridesByCode = new Map(current.map((r) => [r.componentCode, r]));
    const override = overridesByCode.get(code) ?? null;

    if (override && override.isEnabled === false) return 0;

    const context: Record<string, number> = {};
    for (const dep of extractDependencies(component, override)) {
      if (context[dep] !== undefined) continue;
      const depComponent = await this.scopedPrisma.salaryComponent.findFirst({
        where: { organizationId, code: dep },
      });
      if (!depComponent) continue;
      context[dep] = resolveComponentValue(
        depComponent,
        overridesByCode.get(dep) ?? null,
        {},
      );
    }

    return resolveComponentValue(component, override, context);
  }

  private async resolveComponentOrThrow(
    dto: { componentId?: string; componentCode?: string },
    organizationId: string,
  ): Promise<SalaryComponent> {
    const component = await this.resolveComponent(dto, organizationId);
    if (!component) throw new NotFoundException('Salary component not found.');
    return component;
  }

  private resolveComponent(
    dto: { componentId?: string; componentCode?: string },
    organizationId: string,
  ): Promise<SalaryComponent | null> {
    if (!dto.componentId && !dto.componentCode) return Promise.resolve(null);
    const where: Prisma.SalaryComponentWhereInput = dto.componentId
      ? { id: dto.componentId, organizationId }
      : { code: dto.componentCode, organizationId };
    return this.scopedPrisma.salaryComponent.findFirst({ where });
  }

  private async assertEmployeeExists(
    employeeId: string,
    organizationId: string,
  ) {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: employeeId, organizationId },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
  }
}
