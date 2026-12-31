// Purpose: Employee expense-reimbursement claim submission and manager/HR review.
// Responsibilities: Owns receipt-URL signing (withSignedReceipt, same relativeKey pattern as
// DocumentsService.withSignedUrl) on every read, and department-scoped review authorization via
// assertManagerDeptScope.
import { markOpenPayrollStale } from '../payroll/payroll-period-guard';
import * as path from 'path';
import {
  findAutoApprover,
  loadAutoApproval,
  reimbursementQualifies,
} from '../common/auto-approval';
import { EMPLOYEE_RELATION_ORDER_BY, compareEmployees } from '../common/employee-order';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  NotificationCategory,
  Prisma,
  Reimbursement,
  ReimbursementCategory,
  ReimbursementStatus,
  Role,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { signFileToken } from '../files/file-token';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import {
  CreateReimbursementBatchDto,
  CreateReimbursementDto,
} from './dto/create-reimbursement.dto';
import { ReimbursementFormQueryDto } from './dto/reimbursement-form-query.dto';
import { renderReimbursementFormPdf } from './reimbursement-form-pdf';
import { BrandingLookupService } from '../company-brands/branding-lookup.service';
import { readStoredFile } from '../files/file-storage.config';
import { detectRasterExtension } from '../reports/report-export';
import {
  buildReimbursementFormWorkbook,
  type ReimbursementFormData,
} from './reimbursement-form';
import { ReviewReimbursementDto } from './dto/review-reimbursement.dto';
import { QueryReimbursementDto } from './dto/query-reimbursement.dto';
import { paginate, skip } from '../common/pagination';
import {
  assertManagerDeptScope,
  deptScopedEmployeeIds,
  isScopedReviewer,
} from '../common/dept-scope';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { todayInOrgTz } from '../common/org-date';

import { dmyText } from '../payroll/format-date';
import { requireReason } from '../common/require-reason';
type Actor = Omit<User, 'password'>;

const EXTERNAL_URL_RE = /^https?:\/\//i;

// How far back an expense may be claimed.
const MAX_CLAIM_AGE_DAYS = 365;
const DOUBLE_SUBMIT_WINDOW_MS = 10_000;

@Injectable()
export class ReimbursementsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly emailTemplatesService: EmailTemplatesService,
    // The company name, logo and address that go on a person's documents (their sister company's, else the organization's).
    private readonly brandingLookup: BrandingLookupService,
  ) {}

  private async getOrgTimezone(organizationId: string): Promise<string> {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    return org?.timezone ?? 'Asia/Kolkata';
  }

  // receiptUrl is stored as the relativeKey from POST /files/upload/documents
  // — never servable as-is, so every read signs it fresh, same pattern as
  // DocumentsService.withSignedUrl. The signed /files/<token> URL carries no extension, so receiptFileName (the
  // stored file's own name, e.g. "EMP-001-documents-1a2b3c4d.pdf") is returned beside it: clients need it to tell an
  // image from a PDF, and to name a downloaded copy so the device opens it with the right viewer.
  private withSignedReceipt<T extends Reimbursement>(
    claim: T,
  ): T & { receiptFileName?: string } {
    if (!claim.receiptUrl || EXTERNAL_URL_RE.test(claim.receiptUrl)) {
      return claim;
    }
    return {
      ...claim,
      receiptUrl: `/files/${signFileToken(claim.organizationId, claim.receiptUrl)}`,
      receiptFileName: path.basename(claim.receiptUrl),
    };
  }

  async findAll(
    query: QueryReimbursementDto,
    actor: Actor,
    organizationId: string,
  ) {
    const where: Prisma.ReimbursementWhereInput = { organizationId };

    if (actor.role === Role.EMPLOYEE) {
      where.employeeId = actor.id;
    } else if (await isScopedReviewer(this.scopedPrisma, actor, organizationId)) {
      const deptIds = await deptScopedEmployeeIds(
        this.scopedPrisma,
        actor,
        organizationId,
      );
      if (query.employeeId) {
        // Narrows to one department member (or the manager themself, for
        // "My Reimbursements") instead of the whole department — never
        // widens it: the requested id must already be within the
        // manager's own dept scope, same boundary the unfiltered branch
        // below enforces.
        if (!deptIds.includes(query.employeeId)) {
          throw new ForbiddenException(
            "Not authorized to view this employee's reimbursements.",
          );
        }
        where.employeeId = query.employeeId;
      } else {
        where.employeeId = { in: deptIds };
      }
    } else if (query.employeeId) {
      where.employeeId = query.employeeId;
    }
    if (query.status) where.status = query.status;
    if (query.from || query.to) {
      where.claimDate = {
        ...(query.from && { gte: query.from }),
        ...(query.to && { lte: query.to }),
      };
    }

    const result = await paginate(
      () =>
        this.scopedPrisma.reimbursement.findMany({
          where,
          include: {
            employee: { select: { id: true, name: true, employeeId: true, profileImage: true } },
            // Who decided it, so the approvals lists can show a Decided by column.
            approvedBy: { select: { id: true, name: true } },
          },
          orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { createdAt: 'desc' }],
          skip: skip(query.page, query.limit),
          take: query.limit,
        }),
      () => this.scopedPrisma.reimbursement.count({ where }),
      query.page,
      query.limit,
    );
    return {
      ...result,
      data: result.data.map((c) => this.withSignedReceipt(c)),
    };
  }

  // The rules every claim date has to meet (a claim is for an expense that has already happened, is not older than a
  // year, and is not from before the person joined).
  private assertClaimDateAllowed(claimDate: string, actor: Actor) {
    // A claim is for an expense that has already happened. One day of slack covers timezones ahead of UTC.
    const latestAllowed = new Date(Date.now() + 86400000)
      .toISOString()
      .slice(0, 10);
    if (claimDate > latestAllowed) {
      throw new BadRequestException('The claim date cannot be in the future.');
    }
    // ...and not one from years ago: a claim older than a year is no longer something to reimburse.
    const earliestAllowed = new Date(Date.now() - MAX_CLAIM_AGE_DAYS * 86400000)
      .toISOString()
      .slice(0, 10);
    if (claimDate < earliestAllowed) {
      throw new BadRequestException(
        `A claim cannot be older than ${MAX_CLAIM_AGE_DAYS} days. Raise it with HR if it is genuinely older.`,
      );
    }
    // ...and not one from before the person joined (the same rule as punches, regularization, WFH, leave and comp-off).
    const joinedOn = actor.joiningDate.toISOString().slice(0, 10);
    if (claimDate < joinedOn) {
      throw new BadRequestException(
        `The claim date cannot be before your joining date (${dmyText(joinedOn)}).`,
      );
    }
  }

  // Two expenses can share a date, category and amount (two ₹20 bus fares), so a matching older claim is not a
  // duplicate. Only an identical claim re-sent within a few seconds (double-click, network retry) is refused.
  private findJustSubmitted(
    claim: {
      category: ReimbursementCategory;
      amount: number;
      claimDate: string;
      description: string;
      receiptUrl: string;
    },
    employeeId: string,
    organizationId: string,
  ) {
    return this.scopedPrisma.reimbursement.findFirst({
      where: {
        organizationId,
        employeeId,
        ...claim,
        status: { not: ReimbursementStatus.REJECTED },
        createdAt: { gte: new Date(Date.now() - DOUBLE_SUBMIT_WINDOW_MS) },
      },
    });
  }

  async create(
    dto: CreateReimbursementDto,
    actor: Actor,
    organizationId: string,
  ) {
    this.assertClaimDateAllowed(dto.claimDate, actor);
    // A missing (or null) category is "Other", not an error.
    const category = dto.category ?? ReimbursementCategory.OTHER;
    const resent = await this.findJustSubmitted(
      {
        category,
        amount: dto.amount,
        claimDate: dto.claimDate,
        description: dto.description ?? '',
        receiptUrl: dto.receiptUrl ?? '',
      },
      actor.id,
      organizationId,
    );
    if (resent) {
      throw new ConflictException(
        'This claim was submitted a moment ago. If it is a separate expense, wait a few seconds and submit it again.',
      );
    }

    const claim = await this.scopedPrisma.reimbursement.create({
      data: {
        organizationId,
        employeeId: actor.id,
        category,
        amount: dto.amount,
        claimDate: dto.claimDate,
        description: dto.description ?? '',
        receiptUrl: dto.receiptUrl ?? '',
      },
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'REIMBURSEMENT_SUBMITTED',
      module: 'PAYROLL',
      organizationId,
      targetId: claim.id,
      details: {
        employeeId: actor.id,
        category: dto.category,
        amount: dto.amount,
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: actor.id,
      eventKey: 'REIMBURSEMENT_SUBMITTED',
      performedById: actor.id,
      description: `Submitted a reimbursement claim of ${dto.amount} for ${dto.category}.`,
    });
    // Companies that turned on automatic approval: a claim within the amount limit that carries a receipt is approved right
    // away through the normal review path (paying it is still a separate step).
    const autoApproved = await this.tryAutoApprove(claim.id, Number(dto.amount), !!dto.receiptUrl, actor, organizationId);
    if (autoApproved) return autoApproved;
    // Reimbursements are reviewed by HR/Admin only, so they are told directly (no manager step).
    await this.notificationsService.notifyReviewers({
      organizationId,
      requester: actor,
      title: 'Reimbursement Claim Submitted',
      message: `${actor.name} submitted a reimbursement claim of ${dto.amount} for ${dto.category}, pending review.`,
      category: NotificationCategory.PAYROLL,
    });

    return this.withSignedReceipt(claim);
  }

  // One submit for one category on several dates: each row (date + amount, optional note) becomes its own claim, so HR
  // still approves, rejects and pays every date on its own. All-or-nothing: if any row is not allowed (bad date,
  // already claimed) nothing is created and the message names the row.
  async createMany(
    dto: CreateReimbursementBatchDto,
    actor: Actor,
    organizationId: string,
  ) {
    const category = dto.category ?? ReimbursementCategory.OTHER;
    const seen = new Set<string>();
    for (const item of dto.items) {
      this.assertClaimDateAllowed(item.claimDate, actor);
      const key = `${item.claimDate}|${item.amount}`;
      if (seen.has(key)) {
        throw new BadRequestException(
          `${dmyText(item.claimDate)} is listed twice with the same amount. Remove the repeated row.`,
        );
      }
      seen.add(key);
      const resent = await this.findJustSubmitted(
        {
          category,
          amount: item.amount,
          claimDate: item.claimDate,
          description: item.description ?? dto.description ?? '',
          receiptUrl: dto.receiptUrl ?? '',
        },
        actor.id,
        organizationId,
      );
      if (resent) {
        throw new ConflictException(
          `The claim for ${dmyText(item.claimDate)} was submitted a moment ago. If it is a separate expense, wait a few seconds and submit it again.`,
        );
      }
    }

    const claims = await this.scopedPrisma.$transaction(async (tx) => {
      const created: Reimbursement[] = [];
      for (const item of dto.items) {
        created.push(
          await tx.reimbursement.create({
            data: {
              organizationId,
              employeeId: actor.id,
              category,
              amount: item.amount,
              claimDate: item.claimDate,
              description: item.description ?? dto.description ?? '',
              receiptUrl: dto.receiptUrl ?? '',
            },
          }),
        );
      }
      return created;
    });

    for (const claim of claims) {
      await this.auditLogService.log({
        actorId: actor.id,
        action: 'REIMBURSEMENT_SUBMITTED',
        module: 'PAYROLL',
        organizationId,
        targetId: claim.id,
        details: { employeeId: actor.id, category, amount: claim.amount },
      });
      await this.timelineService.logEvent({
        organizationId,
        employeeId: actor.id,
        eventKey: 'REIMBURSEMENT_SUBMITTED',
        performedById: actor.id,
        description: `Submitted a reimbursement claim of ${claim.amount} for ${category}.`,
      });
    }
    const total = claims.reduce((sum, c) => sum + c.amount, 0);
    // One notification for the whole submit, not one per date.
    await this.notificationsService.notifyReviewers({
      organizationId,
      requester: actor,
      title: 'Reimbursement Claims Submitted',
      message: `${actor.name} submitted ${claims.length} reimbursement claims for ${category} totalling ${Math.round(total * 100) / 100}, pending review.`,
      category: NotificationCategory.PAYROLL,
    });
    return claims.map((c) => this.withSignedReceipt(c));
  }

  // The month's claims as the company's Expense Reimbursement Form (Excel): one sheet per employee, in claim-date order,
  // rejected claims left out. Employees (and Managers) get their own form only; Admin/HR can name employees or get every
  // employee who has claims that month.
  async monthlyForm(
    query: ReimbursementFormQueryDto,
    actor: Actor,
    organizationId: string,
  ): Promise<{ buffer: Buffer; filename: string; contentType: string }> {
    const mm = String(query.month).padStart(2, '0');
    const from = `${query.year}-${mm}-01`;
    const lastDay = new Date(Date.UTC(query.year, query.month, 0)).getUTCDate();
    const to = `${query.year}-${mm}-${String(lastDay).padStart(2, '0')}`;
    const isHr = actor.role === Role.ADMIN || actor.role === Role.HR;
    const requested = (query.employeeIds ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    if (!isHr && requested.some((id) => id !== actor.id)) {
      throw new ForbiddenException('You can only download your own reimbursement form.');
    }
    const claims = await this.scopedPrisma.reimbursement.findMany({
      where: {
        organizationId,
        claimDate: { gte: from, lte: to },
        status: { not: ReimbursementStatus.REJECTED },
        ...(isHr
          ? requested.length > 0
            ? { employeeId: { in: requested } }
            : {}
          : { employeeId: actor.id }),
      },
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            employeeId: true,
            companyRank: true,
            designation: true,
            email: true,
            contactNumber: true,
            brandId: true,
            department: { select: { name: true } },
          },
        },
      },
      orderBy: [{ claimDate: 'asc' }, { createdAt: 'asc' }],
    });
    const monthName = new Date(Date.UTC(query.year, query.month - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
    if (claims.length === 0) {
      throw new BadRequestException(`There are no reimbursement claims for ${monthName} ${query.year}.`);
    }
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: {
        name: true,
        companyName: true,
        legalName: true,
        registeredAddress: true,
        corporateAddress: true,
        city: true,
        state: true,
        pincode: true,
        contactEmail: true,
        gstin: true,
      },
    });
    const place = [org?.city, org?.state].filter(Boolean).join(', ');
    const orgAddress = [org?.registeredAddress || org?.corporateAddress, [place, org?.pincode].filter(Boolean).join(' - ')]
      .filter(Boolean)
      .join('\n');
    // The letterhead is the employee's own company (a sister company's name, logo and address when they have one), read
    // from Organization Settings - nothing is typed into the form. One lookup per company, shared by its employees.
    const companyCache = new Map<string, Promise<ReimbursementFormData['company']>>();
    const companyFor = (brandId: string | null): Promise<ReimbursementFormData['company']> => {
      const key = brandId ?? '';
      let found = companyCache.get(key);
      if (!found) {
        found = (async () => {
          const b = await this.brandingLookup.forBrand(organizationId, brandId);
          const logoBytes = b.logoUrl ? await readStoredFile(b.logoUrl).catch(() => null) : null;
          // PDF logos must be PNG or JPEG; anything else is left off rather than breaking the form.
          const logo = logoBytes && ['png', 'jpeg'].includes(detectRasterExtension(logoBytes) ?? '') ? logoBytes : null;
          return {
            name: b.legalName || b.companyName,
            address: b.brandId ? b.address ?? '' : b.address ? [b.address, [place, org?.pincode].filter(Boolean).join(' - ')].filter(Boolean).join('\n') : orgAddress,
            contactLine: [b.contactEmail ? `Email: ${b.contactEmail}` : '', (b.brandId ? b.registration.gstin : org?.gstin) ? `GST: ${b.brandId ? b.registration.gstin : org?.gstin}` : ''].filter(Boolean).join('                       '),
            city: org?.city ?? '',
            logo,
            phone: b.phone ?? '',
            email: b.contactEmail ?? '',
            website: b.website ?? '',
            gstin: (b.brandId ? b.registration.gstin : org?.gstin) ?? '',
          };
        })();
        companyCache.set(key, found);
      }
      return found;
    };
    const categoryLabel = (c: ReimbursementCategory) => c.charAt(0) + c.slice(1).toLowerCase();

    const byEmployee = new Map<string, typeof claims>();
    for (const c of claims) {
      const list = byEmployee.get(c.employeeId) ?? [];
      list.push(c);
      byEmployee.set(c.employeeId, list);
    }
    const forms: ReimbursementFormData[] = [];
    const groups = [...byEmployee.values()].sort((a, b) => compareEmployees(a[0].employee, b[0].employee));
    for (const list of groups) {
        const e = list[0].employee;
        const decided = list.filter((c) => c.status === ReimbursementStatus.APPROVED || c.status === ReimbursementStatus.PAID);
        const decision =
          decided.length === list.length
            ? 'Approved'
            : decided.length === 0
              ? 'Pending'
              : `Partly approved (${decided.length} of ${list.length})`;
        const remarks = [...new Set(list.map((c) => c.reviewComments.trim()).filter(Boolean))].join('; ');
        const approvedOn = decided.map((c) => c.approvedDate ?? '').filter(Boolean).sort().pop() ?? '';
        const allPaid = list.every((c) => c.status === ReimbursementStatus.PAID);
        const paidOn = allPaid ? (list.map((c) => c.paidDate ?? '').filter(Boolean).sort().pop() ?? '') : '';
        forms.push({
          company: await companyFor(e.brandId ?? null),
          employee: {
            name: e.name,
            code: e.employeeId ?? '',
            department: e.department?.name ?? '',
            designation: e.designation ?? '',
            email: e.email,
            mobile: e.contactNumber ?? '',
          },
          number: `REIM-${query.year}${mm}-${e.employeeId ?? ''}`,
          periodFrom: dmyText(from),
          periodTo: dmyText(to),
          lines: list.map((c) => ({
            date: dmyText(c.claimDate),
            category: categoryLabel(c.category),
            description: c.description,
            amount: c.amount,
            receipt: !!c.receiptUrl,
          })),
          approval: { decision, remarks, date: approvedOn ? dmyText(approvedOn) : '' },
          paymentProcessedOn: paidOn ? dmyText(paidOn) : '',
        });
    }
    const asExcel = query.format === 'xlsx';
    const buffer = asExcel ? await buildReimbursementFormWorkbook(forms) : await renderReimbursementFormPdf(forms);
    const who = forms.length === 1 ? forms[0].employee.code || forms[0].employee.name : 'All_Employees';
    return {
      buffer,
      filename: `Reimbursement_Form_${who}_${monthName.slice(0, 3)}-${query.year}.${asExcel ? 'xlsx' : 'pdf'}`.replace(/[^A-Za-z0-9._-]/g, '_'),
      contentType: asExcel ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/pdf',
    };
  }

  // Returns the approved claim, or null when it does not qualify (or anything goes wrong: it then stays pending).
  private async tryAutoApprove(id: string, amount: number, hasReceipt: boolean, requester: Actor, organizationId: string) {
    try {
      const rules = await loadAutoApproval(this.scopedPrisma, organizationId);
      if (!reimbursementQualifies(rules.reimbursement, amount, hasReceipt)) return null;
      const approver = await findAutoApprover(this.scopedPrisma, organizationId, requester.id);
      if (!approver) return null;
      return await this.review(id, { status: ReimbursementStatus.APPROVED }, approver, organizationId);
    } catch {
      return null;
    }
  }

  // An employee takes back their own claim while it is still waiting. Once reviewed it can no longer be withdrawn.
  async withdraw(id: string, actor: Actor, organizationId: string) {
    const claim = await this.scopedPrisma.reimbursement.findFirst({
      where: { id, organizationId, employeeId: actor.id },
    });
    if (!claim) throw new NotFoundException('Reimbursement claim not found.');
    const res = await this.scopedPrisma.reimbursement.deleteMany({
      where: { id, organizationId, employeeId: actor.id, status: ReimbursementStatus.PENDING },
    });
    if (res.count === 0) {
      throw new ConflictException('This claim has already been reviewed, so it can no longer be withdrawn.');
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'REIMBURSEMENT_WITHDRAWN',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: { employeeId: actor.id, amount: claim.amount },
    });
    return { id, withdrawn: true };
  }

  async review(
    id: string,
    dto: ReviewReimbursementDto,
    actor: Actor,
    organizationId: string,
  ) {
    // A Manager decides their team's claims; recording the payout stays with Admin / HR.
    if (dto.status === 'PAID' && actor.role === Role.MANAGER) {
      throw new ForbiddenException('Only Admin or HR can mark a claim as paid.');
    }
    if (dto.status === 'REJECTED') requireReason(dto.reviewComments, 'rejecting a reimbursement claim');
    const claim = await this.scopedPrisma.reimbursement.findFirst({
      where: { id, organizationId },
    });
    if (!claim) throw new NotFoundException('Reimbursement claim not found.');
    await assertManagerDeptScope(
      this.scopedPrisma,
      actor,
      organizationId,
      claim.employeeId,
    );
    await this.auditLogService.logSelfApproval(actor, {
      module: 'PAYROLL',
      targetId: id,
      employeeId: claim.employeeId,
      request: 'Reimbursement',
    });

    // Forward-only state machine: PAID and REJECTED are both terminal —
    // once money has actually gone out (PAID) or a claim has been turned
    // down (REJECTED), no further status flip is legitimate. Previously
    // review() only checked the *target* status's own preconditions (e.g.
    // "PAID needs APPROVED first") and never the claim's *current* status,
    // so a PAID claim could be flipped straight to REJECTED — a
    // financially contradictory "paid but rejected" record with
    // paidDate/paidById/paymentMode all still populated.
    const TERMINAL_STATUSES: ReimbursementStatus[] = [
      ReimbursementStatus.PAID,
      ReimbursementStatus.REJECTED,
    ];
    if (TERMINAL_STATUSES.includes(claim.status)) {
      throw new BadRequestException(
        `This claim is already ${claim.status.toLowerCase()} and cannot be changed further.`,
      );
    }
    // APPROVED can only move forward to PAID — rejecting it would leave a
    // REJECTED row with stale approvedById/approvedDate.
    if (
      claim.status === ReimbursementStatus.APPROVED &&
      dto.status === 'REJECTED'
    ) {
      throw new BadRequestException(
        'An approved reimbursement cannot be rejected.',
      );
    }
    // PAID is a separate step from the initial Approve/Reject decision — a
    // claim must already be APPROVED before it can be marked PAID (mirrors
    // Leave Encashment's PENDING -> APPROVED -> PROCESSED chain, which has
    // the same single-direction-forward-only shape).
    if (dto.status === 'PAID' && claim.status !== 'APPROVED') {
      throw new BadRequestException(
        'Only an approved claim can be marked as paid.',
      );
    }
    if (dto.status === 'PAID' && !dto.paymentMode) {
      throw new BadRequestException(
        'Payment mode (cash, cheque, or transfer) is required to mark a claim as paid.',
      );
    }
    // A payout is recorded after it happened: not in the future, and not before the expense itself.
    if (dto.status === 'PAID' && dto.paidDate) {
      const todayForPaidDate = todayInOrgTz(
        await this.getOrgTimezone(organizationId),
      );
      if (dto.paidDate > todayForPaidDate) {
        throw new BadRequestException('The paid date cannot be in the future.');
      }
      if (dto.paidDate < claim.claimDate) {
        throw new BadRequestException(
          'The paid date cannot be before the claim date.',
        );
      }
    }

    // Guarded compare-and-swap: the claim's pre-checked status is
    // re-asserted in the write's own `where`, not just the checks above —
    // two concurrent review() calls on the same claim (double-click, or a
    // retried request) can't both win.
    const today = todayInOrgTz(await this.getOrgTimezone(organizationId));
    const { count } = await this.scopedPrisma.reimbursement.updateMany({
      where: { id, organizationId, status: claim.status },
      data:
        dto.status === 'PAID'
          ? {
              status: dto.status,
              reviewComments: dto.reviewComments ?? claim.reviewComments,
              // A free-form date, not always "today" — approval can land on
              // the last day of a month while the actual payout is recorded
              // a day (or more) later, or backdated to match a real payout.
              paidDate: dto.paidDate ?? today,
              paidById: actor.id,
              paymentMode: dto.paymentMode,
            }
          : {
              status: dto.status,
              reviewComments: dto.reviewComments ?? '',
              approvedById: actor.id,
              ...(dto.status === 'APPROVED' && { approvedDate: today }),
            },
    });
    if (count === 0) {
      throw new ConflictException(
        'This claim was already reviewed — please refresh and try again.',
      );
    }
    const updated = await this.scopedPrisma.reimbursement.findFirstOrThrow({
      where: { id, organizationId },
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'REIMBURSEMENT_REVIEWED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: { employeeId: claim.employeeId, status: dto.status },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: claim.employeeId,
      eventKey: 'REIMBURSEMENT_REVIEWED',
      performedById: actor.id,
      description: `Reimbursement claim ${dto.status.toLowerCase()}.`,
    });

    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: claim.employeeId, organizationId },
    });
    if (employee) {
      const title = `Reimbursement Claim ${dto.status}`;
      const paidSuffix =
        dto.status === 'PAID' && dto.paymentMode
          ? ` (via ${dto.paymentMode.toLowerCase()})`
          : '';
      const message = `Your reimbursement claim of ${claim.amount} for ${claim.category} has been ${dto.status.toLowerCase()}${paidSuffix}.${dto.reviewComments ? ` Comments: ${dto.reviewComments}` : ''}`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.GENERAL,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'REIMBURSEMENT_STATUS',
        {
          employeeName: employee.name,
          amount: String(claim.amount),
          category: claim.category,
          status: dto.status,
          comments: dto.reviewComments ?? '',
        },
        { subject: title, html: message },
      );
      // Fire-and-forget — the review decision has already committed.
      void this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    }

    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId: claim.employeeId }, undefined).catch(() => 0);
    return this.withSignedReceipt(updated);
  }

  // Bulk approve/mark-paid — loops the single-claim review() above (same
  // Promise.allSettled-per-item isolation idiom used by
  // PayrollService.calculate()) so one claim's failure (wrong dept scope,
  // already-reviewed, wrong status for a PAID transition) doesn't abort the
  // rest of the batch. Returns which ids actually succeeded vs failed with
  // why, so the frontend can report a partial result truthfully.
  async bulkReview(
    ids: string[],
    dto: ReviewReimbursementDto,
    actor: Actor,
    organizationId: string,
  ) {
    const results = await Promise.allSettled(
      ids.map((id) => this.review(id, dto, actor, organizationId)),
    );
    const succeeded: string[] = [];
    const failed: { id: string; message: string }[] = [];
    results.forEach((result, idx) => {
      if (result.status === 'fulfilled') {
        succeeded.push(ids[idx]);
      } else {
        failed.push({
          id: ids[idx],
          message:
            result.reason instanceof Error
              ? result.reason.message
              : 'Failed to review claim.',
        });
      }
    });
    return { succeeded, failed };
  }
}
