// Purpose: Manages employee loans (advances) — sanctioning (direct or via employee request/HR
// approve-reject), status transitions, and repayment recording.
// Responsibilities: Owns EMI calculation at creation/approval (calculateEmi) and outstanding-balance
// bookkeeping on each repayment; recordRepayment() is called by the payroll engine when an EMI is deducted,
// but is also exposed for HR to record/adjust a repayment manually.
// Important: getRepayments() re-applies the EMPLOYEE-can-only-see-own-loan and MANAGER-own-dept-only checks
// independently of findAll's filter, since it's reached directly by loan id rather than through the pre-filtered list.
import { markOpenPayrollStale } from '../payroll/payroll-period-guard';
import { loanIneligibilityReason } from './loan-eligibility';
import { EMPLOYEE_RELATION_ORDER_BY } from '../common/employee-order';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CalcType,
  LoanStatus,
  LoanType,
  NotificationCategory,
  PayrollRunStatus,
  Prisma,
  Role,
  SalaryComponentType,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { calculateEmi, payoffAmount, splitRepayment } from './loan-math';
import { emiCapError, loanStartBeforeRequestError, loanStartError } from './loan-limits';
import { resolveCurrentRows } from '../employee-salary-components/salary-structure-math';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { CreateLoanDto } from './dto/create-loan.dto';
import { RequestLoanDto } from './dto/request-loan.dto';
import { ApproveLoanDto } from './dto/approve-loan.dto';
import { RejectLoanDto } from './dto/reject-loan.dto';
import { UpdateLoanStatusDto } from './dto/update-loan-status.dto';
import { RecordRepaymentDto } from './dto/record-repayment.dto';
import { QueryLoanDto } from './dto/query-loan.dto';
import { paginate, skip } from '../common/pagination';
import {
  assertManagerDeptScope,
  deptScopedEmployeeIds,
  inReviewerScope,
  isScopedReviewer,
} from '../common/dept-scope';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { dmyText } from '../payroll/format-date';
import { sendOccasionEmail } from '../email-templates/send-occasion-email';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { orgToday } from '../common/org-today';

type Actor = Omit<User, 'password'>;

@Injectable()
export class LoansService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly emailTemplatesService: EmailTemplatesService,
  ) {}

  // A salary Advance is an early draw against the employee's own upcoming
  // pay — the money is already theirs, so unlike a Loan it's never
  // interest-bearing. Enforced wherever a rate gets set (direct create and
  // approve()) rather than just defaulted, so HR can't accidentally sneak
  // interest onto an advance by typing a non-zero rate.
  private assertAdvanceIsInterestFree(
    loanType: LoanType,
    interestRate: number,
  ): void {
    if (loanType === LoanType.ADVANCE && interestRate > 0) {
      throw new BadRequestException(
        'A salary advance is interest-free — set 0%, or use Loan instead if interest applies.',
      );
    }
  }

  // What the employee takes home in a normal month, the base for the EMI cap. From their latest payroll runs: the
  // best of the last three (net pay with any loan EMI added back), so one short month does not understate it. With no
  // payroll yet, the fixed earnings of their current salary structure.
  private async netMonthlySalary(
    employeeId: string,
    organizationId: string,
  ): Promise<number> {
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId,
        isFinalSettlement: false,
        runSequence: 0,
        status: { not: PayrollRunStatus.DRAFT },
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
      take: 3,
    });
    const nets = runs
      .map((r) => {
        const emi = (
          (r.deductions ?? []) as unknown as { code: string; amount: number }[]
        )
          .filter((d) => d.code === 'LOAN_EMI')
          .reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
        return r.netPay + emi;
      })
      .filter((n) => n > 0);
    if (nets.length > 0) return Math.max(...nets);

    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: { organizationId, employeeId, isEnabled: true },
      include: { component: { select: { type: true } } },
    });
    const today = await orgToday(this.scopedPrisma, organizationId);
    const total = resolveCurrentRows(rows, today)
      .filter(
        (r) =>
          r.component.type === SalaryComponentType.EARNING &&
          r.valueType === CalcType.FIXED &&
          (r.fixedAmount ?? 0) > 0,
      )
      .reduce(
        (sum, r) =>
          sum +
          (r.amountBasis === 'ANNUAL'
            ? (r.fixedAmount ?? 0) / 12
            : (r.fixedAmount ?? 0)),
        0,
      );
    return Math.round(total);
  }

  // The rules every sanctioned loan/advance must pass, whether HR creates it or approves a request: a sensible first
  // EMI month, an HR/Admin employee's loan only by an Admin, and total EMIs within 30% of net monthly salary.
  private async assertSanctionAllowed(params: {
    employee: User;
    actor: Actor;
    emiAmount: number;
    startMonth: number;
    startYear: number;
    organizationId: string;
    excludeLoanId?: string;
  }): Promise<void> {
    const { employee, actor, emiAmount, organizationId } = params;
    // Eligibility (confirmed and permanent) is checked when an employee applies; whoever sanctions or approves - Admin or HR -
    // is the one who decides, so it does not stop them here.
    const startProblem = loanStartError(params.startMonth, params.startYear);
    if (startProblem) throw new BadRequestException(startProblem);

    if (
      (employee.role === Role.HR || employee.role === Role.ADMIN) &&
      actor.role !== Role.ADMIN
    ) {
      throw new ForbiddenException(
        'A loan or advance for an HR or Admin employee has to be sanctioned by an Admin.',
      );
    }

    const net = await this.netMonthlySalary(employee.id, organizationId);
    if (net <= 0) {
      throw new BadRequestException(
        'This employee has no salary on record (no payroll yet and no salary structure), so the loan limit cannot be checked. Set their salary structure first.',
      );
    }
    const existing = await this.scopedPrisma.loan.findMany({
      where: {
        organizationId,
        employeeId: employee.id,
        status: LoanStatus.ACTIVE,
        outstandingBalance: { gt: 0 },
        ...(params.excludeLoanId ? { id: { not: params.excludeLoanId } } : {}),
      },
      select: { emiAmount: true },
    });
    const totalEmi =
      existing.reduce((sum, l) => sum + l.emiAmount, 0) + emiAmount;
    const capProblem = emiCapError(totalEmi, net);
    if (capProblem) throw new BadRequestException(capProblem);
  }

  async findAll(query: QueryLoanDto, actor: Actor, organizationId: string) {
    const where: Prisma.LoanWhereInput = { organizationId };

    if (actor.role === Role.EMPLOYEE) {
      where.employeeId = actor.id;
    } else if (await isScopedReviewer(this.scopedPrisma, actor, organizationId)) {
      // A manager's own loans (My Loans / Advances) - they borrow like any employee - or one person, or the whole
      // department they manage.
      const scope = await deptScopedEmployeeIds(
        this.scopedPrisma,
        actor,
        organizationId,
      );
      where.employeeId =
        query.employeeId === actor.id
          ? actor.id
          : query.employeeId
            ? { in: scope.filter((id) => id === query.employeeId) }
            : { in: scope };
    } else if (query.employeeId) {
      where.employeeId = query.employeeId;
    }
    if (query.status) where.status = query.status;

    return paginate(
      () =>
        this.scopedPrisma.loan.findMany({
          where,
          include: {
            employee: { select: { id: true, name: true, employeeId: true, profileImage: true, employmentStatus: true, employeeType: true } },
            // closureReason/closedAt are plain scalars on Loan and flow
            // through automatically, but closedBy is a relation — needs an
            // explicit include or the History modal's "Closed by" always
            // reads as blank even when closedById is actually set.
            closedBy: { select: { id: true, name: true } },
            // Who decided it, so the approvals lists can show a Decided by column.
            approvedBy: { select: { id: true, name: true } },
          },
          orderBy: [...EMPLOYEE_RELATION_ORDER_BY, { createdAt: 'desc' }],
          skip: skip(query.page, query.limit),
          take: query.limit,
        }).then((rows) =>
          // For the approver: why a pending request is not from a confirmed permanent employee (null when it is).
          rows.map((r) => ({ ...r, eligibilityNote: r.status === LoanStatus.PENDING ? loanIneligibilityReason(r.employee) : null })),
        ),
      () => this.scopedPrisma.loan.count({ where }),
      query.page,
      query.limit,
    );
  }

  async create(dto: CreateLoanDto, actor: Actor, organizationId: string) {
    // Never reached a real employee-existence/active check before — HR/
    // Admin could sanction a loan against a typo'd or deactivated
    // employeeId and it would go straight to ACTIVE with no error at all.
    const employeeRow = await this.scopedPrisma.user.findFirst({
      where: { id: dto.employeeId, organizationId },
    });
    if (!employeeRow) throw new NotFoundException('Employee not found.');
    if (!employeeRow.isActive) {
      throw new BadRequestException(
        'Cannot sanction a loan for a deactivated employee.',
      );
    }
    if (employeeRow.exitDate) throw new BadRequestException(EXIT_IN_PROGRESS_LOAN_MESSAGE);

    this.assertAdvanceIsInterestFree(
      dto.loanType ?? LoanType.LOAN,
      dto.interestRate ?? 0,
    );
    const emiAmount = calculateEmi(
      dto.principal,
      dto.interestRate ?? 0,
      dto.tenureMonths,
    );
    await this.assertSanctionAllowed({
      employee: employeeRow,
      actor,
      emiAmount,
      startMonth: dto.startMonth,
      startYear: dto.startYear,
      organizationId,
    });

    const loan = await this.scopedPrisma.loan.create({
      data: {
        organizationId,
        employeeId: dto.employeeId,
        loanType: dto.loanType,
        principal: dto.principal,
        interestRate: dto.interestRate ?? 0,
        tenureMonths: dto.tenureMonths,
        emiAmount,
        startMonth: dto.startMonth,
        startYear: dto.startYear,
        outstandingBalance: dto.principal,
        reason: dto.reason ?? '',
        approvedById: actor.id,
      },
    });

    const employee = employeeRow;
    if (employee) {
      const title = 'Loan Sanctioned';
      const message = `${cap(article(loan.loanType))} ${loanKind(loan.loanType)} of ${dto.principal} has been sanctioned for you, repayable as ${emiAmount}/month over ${dto.tenureMonths} month(s) starting ${dto.startMonth}/${dto.startYear}.`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.GENERAL,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'LOAN_SANCTIONED',
        {
          employeeName: employee.name,
          loanType: loan.loanType,
          principal: String(dto.principal),
          emiAmount: String(emiAmount),
          tenureMonths: String(dto.tenureMonths),
        },
        { subject: title, html: message },
      );
      // Fire-and-forget — see reviewWorkArrangement in attendance.service.ts
      // for the general reasoning; sanctioning has already committed.
      void this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    }

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LOAN_ISSUED',
      module: 'PAYROLL',
      organizationId,
      targetId: loan.id,
      details: {
        employeeId: dto.employeeId,
        principal: dto.principal,
        tenureMonths: dto.tenureMonths,
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: dto.employeeId,
      eventKey: 'LOAN_ISSUED',
      performedById: actor.id,
      description: `${cap(loanKind(loan.loanType))} of ${dto.principal} sanctioned.`,
    });

    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId: loan.employeeId }, undefined).catch(() => 0);
    return loan;
  }

  // Self-service counterpart to create() — an employee requesting a loan
  // for themselves rather than HR sanctioning one directly. Sits PENDING
  // until approve()/reject(); interestRate/startMonth/startYear aren't the
  // employee's call, so they're placeholders here (0%, current month/year)
  // that approve() always overwrites with HR's real terms before the loan
  // ever goes ACTIVE — emiAmount below is purely an indicative estimate
  // for the request, not what the employee will actually be held to.
  async request(dto: RequestLoanDto, actor: Actor, organizationId: string) {
    const alreadyPending = await this.scopedPrisma.loan.findFirst({
      where: {
        organizationId,
        employeeId: actor.id,
        status: LoanStatus.PENDING,
      },
      select: { id: true },
    });
    if (alreadyPending) {
      throw new BadRequestException(
        'You already have a loan/advance request waiting for a decision. Wait for it to be reviewed, or ask HR to reject it, before requesting another.',
      );
    }
    const requester = await this.scopedPrisma.user.findFirst({
      where: { id: actor.id, organizationId },
      select: { exitDate: true, employmentStatus: true, employeeType: true },
    });
    if (requester?.exitDate) throw new BadRequestException(EXIT_IN_PROGRESS_LOAN_MESSAGE);
    // Anyone can apply; whether they are confirmed and permanent is for the approver to weigh, so the approver is told below.
    const now = new Date();
    const emiAmount = calculateEmi(dto.principal, 0, dto.tenureMonths);

    const loan = await this.scopedPrisma.loan.create({
      data: {
        organizationId,
        employeeId: actor.id,
        loanType: dto.loanType,
        principal: dto.principal,
        interestRate: 0,
        tenureMonths: dto.tenureMonths,
        emiAmount,
        startMonth: now.getMonth() + 1,
        startYear: now.getFullYear(),
        outstandingBalance: dto.principal,
        reason: dto.reason ?? '',
        status: LoanStatus.PENDING,
      },
    });

    // The HR assigned to the employee (see NotificationsService.reviewersFor), not every HR user.
    const hrUsers = await this.notificationsService.reviewersFor(organizationId, actor, false);
    await this.notificationsService.createMany(
      hrUsers.map((userId) => ({
        organizationId,
        userId,
        title: 'Loan/Advance Request Pending Review',
        message: `${actor.name} requested a ${loanKind(loan.loanType)} of ${dto.principal} over ${dto.tenureMonths} month(s).${requester && loanIneligibilityReason(requester) ? ` Note: ${loanIneligibilityReason(requester)}` : ''}`,
        category: NotificationCategory.GENERAL,
      })),
    );

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LOAN_REQUESTED',
      module: 'PAYROLL',
      organizationId,
      targetId: loan.id,
      details: { principal: dto.principal, tenureMonths: dto.tenureMonths },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: actor.id,
      eventKey: 'LOAN_REQUESTED',
      performedById: actor.id,
      description: `${cap(loanKind(loan.loanType))} of ${dto.principal} requested.`,
    });

    return loan;
  }

  async approve(
    id: string,
    dto: ApproveLoanDto,
    actor: Actor,
    organizationId: string,
  ) {
    const loan = await this.scopedPrisma.loan.findFirst({
      where: { id, organizationId },
    });
    if (!loan) throw new NotFoundException('Loan not found.');
    if (loan.status !== LoanStatus.PENDING) {
      throw new BadRequestException('Only a pending request can be approved.');
    }
    // An HR/Admin can't approve their own loan request — same self-review
    // gate as document/probation reviews elsewhere; ADMIN is exempt since
    // there's no one above an Admin to approve it instead.
    await assertManagerDeptScope(this.scopedPrisma, actor, organizationId, loan.employeeId);
    await this.auditLogService.logSelfApproval(actor, {
      module: 'PAYROLL',
      targetId: id,
      employeeId: loan.employeeId,
      request: 'Loan / advance',
    });

    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: loan.employeeId, organizationId },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
    if (!employee.isActive) {
      throw new BadRequestException(
        'Cannot approve a loan for a deactivated employee.',
      );
    }
    if (employee.exitDate) throw new BadRequestException(EXIT_IN_PROGRESS_LOAN_MESSAGE);

    const beforeRequest = loan.createdAt
      ? loanStartBeforeRequestError(dto.startMonth, dto.startYear, loan.createdAt)
      : null;
    if (beforeRequest) throw new BadRequestException(beforeRequest);
    const interestRate = dto.interestRate ?? 0;
    this.assertAdvanceIsInterestFree(loan.loanType, interestRate);
    const tenureMonths = dto.tenureMonths ?? loan.tenureMonths;
    const emiAmount = calculateEmi(loan.principal, interestRate, tenureMonths);
    await this.assertSanctionAllowed({
      employee,
      actor,
      emiAmount,
      startMonth: dto.startMonth,
      startYear: dto.startYear,
      organizationId,
      excludeLoanId: id,
    });

    // Guarded compare-and-swap: PENDING re-asserted in the write's own
    // `where`, not just the pre-check above, so two concurrent approve()
    // calls on the same request (double-click, or a retried request)
    // can't both win — the loser gets a clean 409 instead of both
    // committing and firing two "approved" notifications/emails.
    const { count } = await this.scopedPrisma.loan.updateMany({
      where: { id, organizationId, status: LoanStatus.PENDING },
      data: {
        status: LoanStatus.ACTIVE,
        interestRate,
        tenureMonths,
        emiAmount,
        startMonth: dto.startMonth,
        startYear: dto.startYear,
        outstandingBalance: loan.principal,
        approvedById: actor.id,
        decisionNote: dto.comments?.trim() || null,
      },
    });
    if (count === 0) {
      throw new ConflictException('This loan request was already reviewed.');
    }
    const updated = await this.scopedPrisma.loan.findFirstOrThrow({
      where: { id, organizationId },
    });

    if (employee) {
      const title = 'Loan Request Approved';
      const message = `Your ${loanKind(loan.loanType)} request of ${loan.principal} has been approved, repayable as ${emiAmount}/month over ${tenureMonths} month(s) starting ${dto.startMonth}/${dto.startYear}.${dto.comments?.trim() ? ` Comments: ${dto.comments.trim()}` : ''}`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.GENERAL,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'LOAN_SANCTIONED',
        {
          employeeName: employee.name,
          loanType: loan.loanType,
          principal: String(loan.principal),
          emiAmount: String(emiAmount),
          tenureMonths: String(tenureMonths),
        },
        { subject: title, html: message },
      );
      // Fire-and-forget — the approval has already committed, so the
      // approver's click shouldn't wait on an SMTP/API round trip.
      void this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    }

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LOAN_APPROVED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: { employeeId: loan.employeeId, principal: loan.principal },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: loan.employeeId,
      eventKey: 'LOAN_APPROVED',
      performedById: actor.id,
      description: `${cap(loanKind(loan.loanType))} of ${loan.principal} approved.`,
    });

    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId: loan.employeeId }, undefined).catch(() => 0);
    return updated;
  }

  async reject(
    id: string,
    dto: RejectLoanDto,
    actor: Actor,
    organizationId: string,
  ) {
    const loan = await this.scopedPrisma.loan.findFirst({
      where: { id, organizationId },
    });
    if (!loan) throw new NotFoundException('Loan not found.');
    if (loan.status !== LoanStatus.PENDING) {
      throw new BadRequestException('Only a pending request can be rejected.');
    }
    await assertManagerDeptScope(this.scopedPrisma, actor, organizationId, loan.employeeId);
    await this.auditLogService.logSelfApproval(actor, {
      module: 'PAYROLL',
      targetId: id,
      employeeId: loan.employeeId,
      request: 'Loan / advance',
    });

    // Guarded compare-and-swap — see approve()'s comment for why.
    const { count } = await this.scopedPrisma.loan.updateMany({
      where: { id, organizationId, status: LoanStatus.PENDING },
      // A rejected request was never paid out, so nothing is owed on it (the requested amount sat in the balance).
      data: {
        status: LoanStatus.REJECTED,
        approvedById: actor.id,
        outstandingBalance: 0,
      },
    });
    if (count === 0) {
      throw new ConflictException('This loan request was already reviewed.');
    }
    const updated = await this.scopedPrisma.loan.findFirstOrThrow({
      where: { id, organizationId },
    });

    const employee = await this.scopedPrisma.user.findFirst({
      where: { id: loan.employeeId, organizationId },
    });
    if (employee) {
      const title = 'Loan Request Rejected';
      const message = dto.reason
        ? `Your ${loanKind(loan.loanType)} request of ${loan.principal} was rejected: ${dto.reason}`
        : `Your ${loanKind(loan.loanType)} request of ${loan.principal} was rejected.`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.GENERAL,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'LOAN_STATUS_UPDATE',
        {
          employeeName: employee.name,
          loanType: loan.loanType,
          status: LoanStatus.REJECTED,
        },
        { subject: title, html: message },
      );
      // Fire-and-forget — the rejection has already committed.
      void this.emailService.send({
        organizationId,
        to: employee.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    }

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'LOAN_REJECTED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: { employeeId: loan.employeeId, reason: dto.reason ?? '' },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: loan.employeeId,
      eventKey: 'LOAN_REJECTED',
      performedById: actor.id,
      description: `${cap(loanKind(loan.loanType))} request rejected.`,
    });

    return updated;
  }

  async updateStatus(
    id: string,
    dto: UpdateLoanStatusDto,
    organizationId: string,
    actorId: string,
  ) {
    const loan = await this.scopedPrisma.loan.findFirst({
      where: { id, organizationId },
    });
    if (!loan) throw new NotFoundException('Loan not found.');
    // A pending request has no terms set yet (interestRate/EMI/start
    // date) — it must go through approve()/reject(), not this generic
    // status flip, so those terms always get filled in together.
    if (loan.status === LoanStatus.PENDING) {
      throw new BadRequestException(
        'Use the approve or reject action for a pending request.',
      );
    }
    // Terminal states can't be transitioned away from — a same-status
    // call is still allowed (e.g. backfilling/correcting closureReason on
    // an already-CLOSED loan), but CLOSED can't be reopened to ACTIVE or
    // swapped to CANCELLED, and vice versa. Without this, the caller's
    // target status was trusted blindly once past PENDING.
    if (
      (loan.status === LoanStatus.CLOSED ||
        loan.status === LoanStatus.CANCELLED) &&
      dto.status !== loan.status
    ) {
      throw new BadRequestException(
        `A ${loan.status.toLowerCase()} loan can't be changed to ${dto.status.toLowerCase()}.`,
      );
    }

    if (
      dto.status === LoanStatus.CLOSED &&
      loan.outstandingBalance > 0 &&
      !dto.reason
    ) {
      throw new BadRequestException(
        'This loan still has an outstanding balance — a reason is required to close it anyway.',
      );
    }
    if (dto.status === LoanStatus.CANCELLED && !dto.reason) {
      throw new BadRequestException('A reason is required to cancel a loan.');
    }

    const isClosureStatus =
      dto.status === LoanStatus.CLOSED || dto.status === LoanStatus.CANCELLED;

    await this.scopedPrisma.loan.updateMany({
      where: { id, organizationId },
      data: {
        status: dto.status,
        ...(isClosureStatus
          ? {
              closureReason: dto.reason ?? '',
              closedAt: new Date(),
              closedById: actorId,
            }
          : {}),
      },
    });
    const updated = await this.scopedPrisma.loan.findFirstOrThrow({
      where: { id, organizationId },
    });

    // Logged unconditionally (not gated on dto.status !== loan.status like
    // the notification below) — a same-status call still changes real
    // fields on the record (e.g. backfilling closureReason on an
    // already-CLOSED loan), and that's exactly the kind of edit an audit
    // trail exists to capture. request()/approve()/reject()/
    // recordRepayment() above all log; this generic status-flip endpoint
    // (Close/Cancel/reopen) previously didn't.
    await this.auditLogService.log({
      actorId,
      action: 'LOAN_STATUS_UPDATED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: loan.employeeId,
        fromStatus: loan.status,
        toStatus: dto.status,
        ...(isClosureStatus ? { reason: dto.reason ?? '' } : {}),
      },
    });

    if (dto.status !== loan.status) {
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: loan.employeeId, organizationId },
      });
      if (employee) {
        const title = `Loan ${dto.status === LoanStatus.CLOSED ? 'Closed' : dto.status === LoanStatus.CANCELLED ? 'Cancelled' : 'Updated'}`;
        const message =
          dto.status === LoanStatus.CLOSED
            ? loan.outstandingBalance === 0
              ? `Your ${loanKind(loan.loanType)} has been fully repaid and is now closed.`
              : `Your ${loanKind(loan.loanType)} has been closed with an outstanding balance of ₹${loan.outstandingBalance}. Reason: ${dto.reason}.`
            : dto.status === LoanStatus.CANCELLED
              ? `Your ${loanKind(loan.loanType)} has been cancelled. Reason: ${dto.reason}.`
              : `Your ${loanKind(loan.loanType)} status is now ${dto.status}.`;
        await this.notificationsService.create({
          organizationId,
          userId: employee.id,
          title,
          message,
          category: NotificationCategory.GENERAL,
        });
        if (dto.status === LoanStatus.CLOSED && loan.outstandingBalance === 0) {
          void this.emailLoanClosed(organizationId, loan);
          return updated;
        }
        const rendered = await this.emailTemplatesService.renderOccasion(
          organizationId,
          'LOAN_STATUS_UPDATE',
          {
            employeeName: employee.name,
            loanType: loan.loanType,
            status: dto.status,
            reason: dto.reason ?? '',
            outstandingBalance: String(loan.outstandingBalance),
          },
          { subject: title, html: message },
        );
        // Fire-and-forget — the status change has already committed.
        void this.emailService.send({
          organizationId,
          to: employee.email,
          subject: rendered.subject,
          html: rendered.html,
        });
      }
    }

    return updated;
  }

  // Called by the payroll engine when a loan EMI is deducted for a given
  // run (payroll-loan integration not built yet — see the payrollRunId
  // deferral comment on LoanRepayment) — exposed here too so HR can
  // manually record/adjust a repayment.
  async recordRepayment(
    id: string,
    dto: RecordRepaymentDto,
    organizationId: string,
    actorId?: string,
  ) {
    const loan = await this.scopedPrisma.loan.findFirst({
      where: { id, organizationId },
    });
    if (!loan) throw new NotFoundException('Loan not found.');
    // Only an active loan is actually being repaid — recording a
    // repayment against PENDING/REJECTED/CANCELLED/CLOSED silently
    // resurrects a loan that was never approved, or reopens one that's
    // already settled.
    if (loan.status !== LoanStatus.ACTIVE) {
      throw new BadRequestException(
        'Only an active loan can have a repayment recorded against it.',
      );
    }

    // A repayment entered by hand (the payroll lock passes its run id and has already capped its own EMI): it cannot be
    // more than what is still owed, and not a second one for a month that already has a repayment (a salary EMI or an
    // earlier entry), which is how a month used to get charged twice.
    if (!dto.payrollRun) {
      const owed = payoffAmount(loan.outstandingBalance, loan.interestRate);
      if (dto.amount > owed) {
        throw new BadRequestException(
          `This is more than is still owed on the loan (${owed}). Enter ${owed} or less.`,
        );
      }
      const sameMonth = await this.scopedPrisma.loanRepayment.findFirst({
        where: {
          organizationId,
          loanId: id,
          month: dto.month,
          year: dto.year,
        },
        select: { id: true },
      });
      if (sameMonth) {
        throw new ConflictException(
          `A repayment for ${dto.month}/${dto.year} is already recorded on this loan.`,
        );
      }
    }

    let principalComponent = 0;
    let interestComponent = 0;
    let outstandingBalance = 0;
    const result = await this.scopedPrisma.$transaction(async (tx) => {
      // Re-read inside the transaction and write via a compare-and-swap
      // (the `where` re-asserts the just-read outstandingBalance) instead
      // of the previous read-outside-transaction + blind updateMany —
      // two concurrent repayments both reading the same stale balance
      // would otherwise both compute against it and the loser's write
      // would win last, silently losing one payment's effect from the
      // stored balance even though both LoanRepayment rows exist. `count
      // === 0` here means another repayment landed first; the caller
      // (payroll engine or HR) should retry against the now-current
      // balance rather than the request racing to a wrong number.
      const current = await tx.loan.findFirstOrThrow({
        where: { id, organizationId },
      });
      // Interest first, then principal — see splitRepayment(). Only the
      // principal part reduces the balance.
      ({ principalComponent, interestComponent } = splitRepayment(
        dto.amount,
        current.outstandingBalance,
        current.interestRate,
      ));
      outstandingBalance = Math.max(
        0,
        Math.round((current.outstandingBalance - principalComponent) * 100) /
          100,
      );
      const status =
        outstandingBalance === 0 ? LoanStatus.CLOSED : current.status;

      const { count } = await tx.loan.updateMany({
        where: {
          id,
          organizationId,
          outstandingBalance: current.outstandingBalance,
        },
        data: { outstandingBalance, status },
      });
      if (count === 0) {
        throw new ConflictException(
          'This loan was updated concurrently — please retry.',
        );
      }

      const repayment = await tx.loanRepayment.create({
        data: {
          organizationId,
          loanId: id,
          payrollRunId: dto.payrollRun ?? null,
          month: dto.month,
          year: dto.year,
          amount: dto.amount,
          principalComponent,
          interestComponent,
          balanceAfter: outstandingBalance,
        },
      });
      const updatedLoan = await tx.loan.findFirstOrThrow({
        where: { id, organizationId },
      });
      return { repayment, loan: updatedLoan };
    });

    if (result.loan.status === LoanStatus.CLOSED ) {
      void this.emailLoanClosed(organizationId, loan);
    }
    await this.auditLogService.log({
      actorId: actorId ?? loan.approvedById ?? loan.employeeId,
      action: 'LOAN_REPAYMENT_RECORDED',
      module: 'PAYROLL',
      organizationId,
      targetId: id,
      details: {
        employeeId: loan.employeeId,
        amount: dto.amount,
        outstandingBalance,
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: loan.employeeId,
      eventKey: 'LOAN_REPAYMENT_RECORDED',
      performedById: actorId ?? loan.approvedById,
      description: `Loan repayment of ${dto.amount} recorded.`,
    });

    // Pay inputs changed: open (calculated, not locked) payroll runs must be recalculated before sign-off.
    await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId: loan.employeeId }, undefined).catch(() => 0);
    return result;
  }

  // "Your loan is fully repaid" (template LOAN_CLOSED). Best-effort.
  private async emailLoanClosed(
    organizationId: string,
    loan: { employeeId: string; loanType: string; principal: number },
  ) {
    try {
      const employee = await this.scopedPrisma.user.findFirst({
        where: { id: loan.employeeId, organizationId },
        select: { name: true, email: true, notificationPreferences: true },
      });
      if (!employee) return;
      await sendOccasionEmail(this.emailService, this.emailTemplatesService, {
        organizationId,
        to: employee.email,
        occasionKey: 'LOAN_CLOSED',
        notificationPreferences: employee.notificationPreferences,
        variables: {
          employeeName: employee.name,
          loanType: loanKind(loan.loanType),
          amount: `₹${loan.principal}`,
          closedOn: dmyText(await orgToday(this.scopedPrisma, organizationId)),
        },
      });
    } catch {
      /* best-effort */
    }
  }

  async getRepayments(id: string, actor: Actor, organizationId: string) {
    const loan = await this.scopedPrisma.loan.findFirst({
      where: { id, organizationId },
      include: { employee: true },
    });
    if (!loan) throw new NotFoundException('Loan not found.');
    // findAll scopes an EMPLOYEE to their own loans, and a MANAGER to their
    // own department's, via the `where` filter — this endpoint is reached
    // by loan id rather than through that pre-filtered list, so it has to
    // apply the same ownership/dept checks directly.
    if (actor.role === Role.EMPLOYEE && loan.employeeId !== actor.id) {
      throw new ForbiddenException('Not authorized to view this loan.');
    }
    // A manager with no department has no team: two null departments are not "the same department".
    if (
      actor.role !== Role.ADMIN &&
      actor.role !== Role.EMPLOYEE &&
      !(await inReviewerScope(this.scopedPrisma, actor, organizationId, loan.employeeId))
    ) {
      throw new ForbiddenException('Not authorized to view this loan.');
    }

    return this.scopedPrisma.loanRepayment.findMany({
      where: { loanId: id, organizationId },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });
  }
}

// A loan or advance is recovered from the final settlement, which may not cover it: nothing new is lent to someone who is
// leaving (their last working day is set) - HR can lend again if the exit is cancelled.
export const EXIT_IN_PROGRESS_LOAN_MESSAGE =
  'This employee is leaving (their last working day is set), so a new loan or advance cannot be given. Cancel the exit first if they are staying.';

// "LOAN" -> "loan", "ADVANCE" -> "advance" for user-facing sentences (the enum value read "A LOAN loan").
function loanKind(type: string): string {
  return type.toLowerCase();
}
function article(type: string): string {
  return /^[aeiou]/i.test(type) ? 'an' : 'a';
}
function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
