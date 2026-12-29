// Purpose: Core employee CRUD — create/list/find/update/deactivate — plus credential issuance and change
// history tracking.
// Responsibilities: Owns password generation and welcome/resend-credentials email content; delegates
// employeeId generation to EmployeeIdService and change-history/timeline logging (logChangesIfAny) inline
// rather than to a shared audit helper; bulkCreate() reuses create() row-by-row so seat limits and role
// defaults stay in one place.
// Important: update() also writes EmployeeMovement history rows for department/designation/grade/manager changes
// (history only — the new values still apply immediately, never on a future effectiveDate). update() writes via updateMany (not update) so the write itself is organizationId-scoped, not
// just pre-checked by findByIdOrThrow — closing an actual tenant-isolation gap, not just a defensive
// pre-check.
import { moveRequestNotices } from './manager-change-notifications';
import { trackProgress } from '../common/bulk-progress';
import { withoutPrivateRecords } from './personal-data-mask';
import { markOpenPayrollStale } from '../payroll/payroll-period-guard';
import { placeholderEmailFor, readLoginPolicy } from '../common/no-email';
import { codeFitsFormat } from './employee-code';
import { startsOnProbation } from './probation-start';
import { isBuiltinSwitchedOff, resolveChosenStatus } from '../organizations/employment-status-config';

// What the import dialog sends in the Company column for "the main company itself" (not a sister company).
const MAIN_COMPANY_KEY = '__MAIN__';
import { inReviewerScope, reviewerScope } from '../common/dept-scope';
import { summarizeDocumentReview, type DocumentReview } from './document-review';
import { disabledModulesOf, featureEnabledFor, sisterCompaniesOn } from '../module-access/module-gate';
import { checkValue, type FieldDef } from '../custom-fields/custom-field-values';
import { FieldTrackingService } from '../field-tracking/field-tracking.service';
import { LettersService } from '../letters/letters.service';
import { handleEventLetter, handleHiringLetters } from '../letters/auto-letter';
import { normalizeWeeklyOffsOverride } from './weekly-off-override';
import { assertEmployeeRoom } from '../module-access/module-gate';
import { buildOrgChart } from './org-chart';
import {
  compareProbation,
  probationBucket,
  probationDaysLeft,
} from './probation-tracker';
import { addMonthsYmd, probationMonthsOf } from '../organizations/org-probation-policy';
import { EMPLOYEE_ORDER_BY } from '../common/employee-order';
import { AttendanceService } from '../attendance/attendance.service';
import { PayrollService } from '../payroll/payroll.service';
import { todayInOrgTz } from '../common/org-date';
import { enumerateDateStrings, resolveShiftConfig, type OrganizationAttendancePrefs } from '../attendance/attendance-shift-config';
import { pickShiftRule, shiftDepartmentFor } from '../attendance/shift-rules';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  NotFoundException, Logger } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { generatePolicyPassword } from '../common/password-policy';
import { isEmail, isDateString, validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  EmploymentStatus,
  Gender,
  OrgListType,
  Prisma,
  AttendanceStatus,
  PayrollRunStatus,
  Role,
  AttendanceMethod,
  SelfieRequirement,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { toSafe } from './to-safe';
import { UsersService } from '../users/users.service';
import { EmployeeIdService } from './employee-id.service';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { frontendUrl } from '../common/frontend-url';
import { escapeHtml } from '../email-templates/email-layout';
import { mapWithConcurrency } from '../common/concurrency';
import { skip } from '../common/pagination';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import { BulkUpdateEmployeesDto } from './dto/bulk-update-employees.dto';
import { UpdateEmployeeDto } from './dto/update-employee.dto';
import { DeactivateEmployeeDto } from './dto/deactivate-employee.dto';
import { ListEmployeesQueryDto } from './dto/list-employees-query.dto';
import { lockedFieldAttempts, stripLockedFields } from './employee-field-lock';
import { assertValidDates, mergePersonalData } from './personal-data';
import {
  Actor,
  collectReportingChain,
  employeeDirectoryScope,
  slimForEmployeeViewer,
} from './employee-query-scope';
import { PrivacyAuditService } from '../privacy/privacy-audit.service';
import { auditSensitive } from '../common/sensitive-audit';
import { reassignReports, reassignDirectReportsBeforeDeactivation } from '../common/manager-reassignment';
import { assertAccountCanLeave } from '../common/account-guard';
import { DEFAULT_EMPLOYEE_TYPES } from '../organizations/employee-types';
import { normalizeEmail } from '../common/normalize-input';
import { LeaveBalanceService } from '../leave-balances/leave-balance.service';
import { dmyText } from '../payroll/format-date';
import { signProfilePhotoLink } from '../files/file-token';
import { formatIndianMobile } from '../common/indian-mobile';
import { orgToday } from '../common/org-today';

const SALT_ROUNDS = Number(process.env.BCRYPT_SALT_ROUNDS ?? 10);
// The original release's ROLES_HR_CAN_ASSIGN — hr_admin may create employee/
// department_head/hr_admin accounts but never an administrator; only an
// ADMIN can create another ADMIN.
const ROLES_HR_CAN_ASSIGN: Role[] = [Role.EMPLOYEE, Role.MANAGER, Role.HR];

const MAX_MANAGER_CHAIN_HOPS = 100;

const addDaysStr = (dateStr: string, days: number): string => {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

// bulkCreate()'s Excel rows carry Gender as a human-typed label (or the
// raw enum value), same reasoning as role/employeeType's name-matching
// below — this resolves either form case-insensitively.
// Bulk import's optional "Selfie at Punch" column (blank = follow the org
// setting). Accepts the label or the raw enum value.
// What a sheet may say for "How attendance is marked" (blank = the company setting).
export const ATTENDANCE_METHOD_LABELS = new Map<string, AttendanceMethod>([
  ['company setting', AttendanceMethod.DEFAULT],
  ['use company setting', AttendanceMethod.DEFAULT],
  ['default', AttendanceMethod.DEFAULT],
  ['mobile', AttendanceMethod.MOBILE],
  ['mobile app', AttendanceMethod.MOBILE],
  ['app', AttendanceMethod.MOBILE],
  ['biometric', AttendanceMethod.BIOMETRIC],
  ['biometric device', AttendanceMethod.BIOMETRIC],
  ['device', AttendanceMethod.BIOMETRIC],
  ['both', AttendanceMethod.BOTH],
  ['either', AttendanceMethod.BOTH],
  ['mobile app or biometric device', AttendanceMethod.BOTH],
  ['mobile and biometric', AttendanceMethod.BOTH],
]);
const SELFIE_LABELS = new Map<string, SelfieRequirement>([
  ['company setting', SelfieRequirement.DEFAULT],
  ['use company setting', SelfieRequirement.DEFAULT],
  ['default', SelfieRequirement.DEFAULT],
  ['required', SelfieRequirement.REQUIRED],
  ['always required', SelfieRequirement.REQUIRED],
  ['not required', SelfieRequirement.NOT_REQUIRED],
  ['not_required', SelfieRequirement.NOT_REQUIRED],
]);

const GENDER_LABELS = new Map<string, Gender>([
  ['male', Gender.MALE],
  ['female', Gender.FEMALE],
  ['other', Gender.OTHER],
  ['prefer not to say', Gender.PREFER_NOT_TO_SAY],
  ['prefer_not_to_say', Gender.PREFER_NOT_TO_SAY],
]);

// Final exit statuses: the person has left, the account is closed, and the status can no longer change.
export const EXIT_STATUSES: EmploymentStatus[] = [
  EmploymentStatus.RELEASED,
  EmploymentStatus.TERMINATED,
  EmploymentStatus.ABSCONDED,
];
// Statuses that are only reached through Resignation / Offboarding, never by editing the field: RESIGNED (serving
// notice - it needs a last working day and a checklist behind it) and the final exits.
export const LEAVING_STATUSES: EmploymentStatus[] = [
  EmploymentStatus.RESIGNED,
  ...EXIT_STATUSES,
];

// Accounts close only through Offboarding (final settlement and clearance first), so every exit is a recorded
// offboarding case: headcount, leavers and attrition stay correct and no final pay is left stranded.
const DEACTIVATION_BLOCKED_MESSAGE =
  'An employee is not deactivated directly. Start their Resignation or Offboarding - the account is closed when the offboarding is completed.';

/** Yes / Y / True / 1 in the import column's Live tracking cell. */
export const wantsTracking = (v: string): boolean => ['yes', 'y', 'true', '1', 'on'].includes(v.trim().toLowerCase());

@Injectable()
export class EmployeesService {
  private readonly logger = new Logger(EmployeesService.name);

  constructor(
    // The tenant-scope-extended client only — including for
    // $transaction(). Using the plain PrismaService's $transaction here
    // would give a transaction client WITHOUT the extension applied (the
    // extension wraps a specific client instance; $transaction called on
    // the unextended instance produces an unextended tx), which would
    // silently defeat the tenant-scope safety net for exactly the write
    // this service most needs it to cover.
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly usersService: UsersService,
    private readonly employeeIdService: EmployeeIdService,
    private readonly timelineService: EmployeeTimelineService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly privacyAudit: PrivacyAuditService,
    private readonly attendanceService: AttendanceService,
    private readonly payrollService: PayrollService,
    private readonly lettersService: LettersService,
    private readonly leaveBalanceService: LeaveBalanceService,
    // Last, so tests that build the service by position keep working. Turns live tracking on / off with the usual notice, audit and consent.
    @Optional() private readonly fieldTracking?: FieldTrackingService,
  ) {}

  async create(
    dto: CreateEmployeeDto,
    actor: Actor & { id: string; role: Role },
    organizationId: string,
    // Internal-only — bulkCreate() sets this to false when HR chose "No
    // email" for the whole batch, so every row still gets created and gets
    // a generated password normally, just without the fire-and-forget send
    // below. Never set by the controller directly: CreateEmployeeDto (the
    // manual "Add Employee" form) has no such flag — its own Email/No-email
    // choice is expressed by whether personalEmail is present at all.
    options?: { sendWelcomeEmail?: boolean; prepareHiringLetters?: boolean; employeeCode?: string },
  ) {
    const sendWelcomeEmail = options?.sendWelcomeEmail ?? true;
    const requestedRole = dto.role ?? Role.EMPLOYEE;
    // Live tracking at creation: Admin / HR only, and only where the company has the feature on (checked before anything is created).
    const wantsTracking = dto.fieldTrackingEnabled === true;
    if (wantsTracking) await this.assertMayTrack(actor, organizationId);
    if (
      actor.role === Role.HR &&
      !ROLES_HR_CAN_ASSIGN.includes(requestedRole)
    ) {
      throw new ForbiddenException(
        'Only an Admin can create an Admin account.',
      );
    }

    // A person with no email gets an undeliverable placeholder login address, but only where the company allows it
    // (Policies > Sign-in); everyone else must have a real one.
    const hasEmail = !!dto.email;
    if (!hasEmail) {
      const orgPolicies = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { policies: true } });
      if (!readLoginPolicy(orgPolicies?.policies).allowNoEmail) {
        throw new BadRequestException('An email address is required. Switch on "People may have no email" in Organization Settings to add someone without one.');
      }
    }
    const existing = hasEmail ? await this.usersService.findByEmail(dto.email as string) : null;
    if (existing) {
      throw new ConflictException('An account with this email already exists.');
    }
    // The Super Admin may cap this company's employee count; bulk import goes through here row by row.
    await assertEmployeeRoom(organizationId);

    await this.assertWorkLocationInOrg(dto.workLocationId, organizationId);
    await this.assertOrgReferences(dto, organizationId);
    const brandId = await this.brandForNewEmployee(dto.brandId, organizationId);
    // Extra managers beyond the primary (an Admin reports to nobody, so none).
    const extraManagers =
      (dto.role ?? Role.EMPLOYEE) === Role.ADMIN
        ? []
        : await this.cleanExtraManagers(dto.additionalReportingManagerIds, dto.reportingManagerId, undefined, organizationId);
    await this.assertContactNumberUnique(dto.contactNumber, organizationId);

    const probationMonths = await this.probationMonths(organizationId);
    const generatedPassword = generatePolicyPassword();
    const hashedPassword = await bcrypt.hash(generatedPassword, SALT_ROUNDS);

    let user: User;
    try {
      user = await this.scopedPrisma.$transaction(async (tx) => {
        // A code supplied by the bulk-import sheet is kept exactly as written; otherwise the next one of the series is issued.
        const employeeId = options?.employeeCode
          ? await this.employeeIdService.claim(tx, organizationId, brandId, options.employeeCode)
          : await this.employeeIdService.generate(tx, organizationId, brandId);
        return tx.user.create({
          data: {
            organizationId,
            employeeId,
            brandId,
            ...(dto.overtimeEligibility ? { overtimeEligibility: dto.overtimeEligibility } : {}),
            ...(dto.alwaysPresent ? { alwaysPresent: true, alwaysPresentFrom: dto.alwaysPresentFrom ?? null } : {}),
            email: dto.email || placeholderEmailFor(employeeId),
            password: hashedPassword,
            name: dto.name,
            role: requestedRole,
            departmentId: dto.departmentId,
            workLocationId: dto.workLocationId ?? undefined,
            requireWorkLocationForPunch:
              dto.requireWorkLocationForPunch ?? undefined,
            selfieRequirement: dto.selfieRequirement ?? undefined,
            locationRequirement: dto.locationRequirement ?? undefined,
            attendanceMethod: dto.attendanceMethod ?? undefined,
            designation: dto.designation ?? '',
            gradeLevel: dto.gradeLevel ?? '',
            employeeCategory: dto.employeeCategory ?? '',
            contactNumber: formatIndianMobile(dto.contactNumber ?? ''),
            gender: dto.gender,
            joiningDate: dto.joiningDate
              ? new Date(dto.joiningDate)
              : undefined,
            // An Admin reports to nobody: their requests are decided by an Admin, never routed to HR.
            reportingManagerId:
              requestedRole === Role.ADMIN ? undefined : dto.reportingManagerId,
            additionalReportingManagerIds: extraManagers,
            employeeType: dto.employeeType ?? 'permanent',
            employmentStatus:
              startsOnProbation(dto) ? 'PROBATION' : 'ONBOARDING',
            // A probation hire gets the end date worked out from the joining date and the company's probation length.
            ...(startsOnProbation(dto) && dto.joiningDate
              ? { probationEndDate: addMonthsYmd(String(dto.joiningDate), probationMonths) }
              : {}),
            // personalEmail rides along at creation (rather than only via the
            // later personal-data PATCH) specifically so the welcome email
            // below always has somewhere to go on the interactive Add
            // Employee path. Absent for bulk-imported rows — see the DTO.
            // No documents exist yet at creation time, so
            // mandatoryDocumentsUploaded is always false here — harmless,
            // since isProfileComplete(...) is false too at this point
            // regardless (only personalEmail is set).
            personalData: dto.personalEmail || dto.dateOfBirth
              ? (mergePersonalData(
                  {},
                  { ...(dto.personalEmail ? { personalEmail: dto.personalEmail } : {}), ...(dto.dateOfBirth ? { dateOfBirth: dto.dateOfBirth } : {}) },
                  false,
                ) as Prisma.InputJsonValue)
              : undefined,
          },
        });
      });
    } catch (err) {
      // The findByEmail pre-check above is a TOCTOU race, not a guarantee —
      // two rows with the same email in the same bulkCreate() batch (or two
      // concurrent create() calls) can both pass it before either commits,
      // so the DB's unique constraint on email is the real backstop. Without
      // this catch, that race surfaced as a raw Prisma
      // PrismaClientKnownRequestError with a full stack trace and local
      // filesystem path leaking straight into the bulkCreate() per-row
      // error / the create() 500 response. Normalize it to the same
      // friendly, non-leaky message the pre-check already uses.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'An account with this email already exists.',
        );
      }
      // departmentId / reportingManagerId can reference a row that doesn't
      // exist (wrong id, or one from another organization — scopedPrisma
      // doesn't validate FK targets, only WHERE clauses) — surface that as
      // a clean 400 instead of letting Postgres's FK-violation bubble up as
      // an unhandled 500 with a raw Prisma stack trace.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2003'
      ) {
        throw new BadRequestException(
          'The specified department or reporting manager was not found.',
        );
      }
      throw err;
    }

    // Welcome email — login URL, login email, employee ID (reference only), set-password link — sent to
    // the personal email HR just entered, since the login mailbox may not
    // exist yet (see resendCredentials() below for that path). Sent
    // after the transaction commits, and EmailService never throws (it
    // falls back to a console dry-run log on any delivery failure), so a
    // bad SMTP/Resend config can't roll back or fail employee creation —
    // the password is also still returned in the response either way, same
    // as the no-email fallback this replaces.
    if (dto.personalEmail && sendWelcomeEmail) {
      const org = await this.scopedPrisma.organization.findFirst({
        where: { id: organizationId },
        select: { companyName: true },
      });
      const companyName = org?.companyName || 'the company';
      // The email carries a one-time set-password link, never the password itself.
      const setPasswordUrl = await this.issueSetPasswordLink(
        user.id,
        organizationId,
      );
      const fallbackHtml = welcomeEmailHtml({
        companyName,
        name: user.name,
        employeeId: user.employeeId,
        email: user.email,
        setPasswordUrl,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'WELCOME_EMAIL',
        {
          employeeName: user.name,
          companyName,
          employeeId: user.employeeId,
          email: user.email,
          setPasswordUrl,
          loginUrl: `${frontendUrl()}/login`,
        },
        { subject: `Welcome to ${companyName} HRMS`, html: fallbackHtml },
        { brandId: user.brandId },
      );
      // Fire-and-forget: EmailService.send() already never throws (falls
      // back to a console dry-run log on any delivery failure internally),
      // but it was previously awaited here anyway — so a slow/unresponsive
      // SMTP provider (a real-world Gmail SMTP handshake routinely takes
      // several seconds, more under load/throttling) held the whole
      // POST /employees response hostage. The frontend's Add Employee
      // dialog waits for that response before closing itself and
      // refreshing the employee list, so on a slow SMTP round-trip the
      // table would appear not to update until the admin gave up and
      // manually reloaded the page — even though the employee row had
      // already been committed to the database well before the email step
      // even started. Not awaiting here lets the request resolve as soon
      // as the DB write (and audit/timeline logging below) is done; the
      // email still goes out moments later in the background.
      void this.emailService
        .send({
          organizationId,
          to: dto.personalEmail,
          subject: rendered.subject,
          html: rendered.html,
        })
        .catch(() => {
          // EmailService.send() already handles/logs its own failures —
          // this is only a backstop against an unexpected synchronous
          // throw turning into an unhandled promise rejection.
        });
    }

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'EMPLOYEE_CREATED',
      module: 'EMPLOYEE',
      organizationId,
      targetId: user.id,
      details: { employeeId: user.employeeId, role: user.role },
    });

    // EMPLOYEE_RECORD_CREATED is the very first entry on a new employee's
    // 360° Employee Timeline — same pairing convention as every other
    // AuditLogService.log() call in this file (see the eventKey calls in
    // logChangesIfAny below), just previously missing for creation itself,
    // which left every new hire's timeline empty until their first
    // subsequent role/designation/department/status change.
    await this.timelineService.logEvent({
      organizationId,
      employeeId: user.id,
      eventKey: 'EMPLOYEE_RECORD_CREATED',
      performedById: actor.id,
    });

    // The hiring letters are prepared the way the company chose (review / send / off). Not for a bulk import, which would flood HR with one notice per row.
    if (options?.prepareHiringLetters !== false) {
      void handleHiringLetters({ letters: this.lettersService, logger: this.logger, prisma: this.scopedPrisma }, { employeeId: user.id, actorId: actor.id, organizationId });
    }

    // After the record exists: switch live tracking on the same way the directory does (notice to the person, audit, consent to follow).
    let trackingOn = false;
    if (wantsTracking && this.fieldTracking) {
      try {
        await this.fieldTracking.setEnabled(actor as never, [user.id], true);
        trackingOn = true;
      } catch (err) {
        this.logger.warn(`Live tracking for new employee ${user.id} could not be switched on: ${(err as Error).message}`);
      }
    }

    return { employee: toSafe(trackingOn ? { ...user, fieldTrackingEnabled: true, fieldTrackingConsentAt: null } : user), generatedPassword };
  }

  // Switching live tracking on or off is for Admin / HR, and only where the company has the feature on.
  private async assertMayTrack(actor: { role: Role }, organizationId: string) {
    if (actor.role !== Role.ADMIN && actor.role !== Role.HR) {
      throw new ForbiddenException('Only Admin or HR can switch live tracking on.');
    }
    if (!(await featureEnabledFor(organizationId, 'feature.field_tracking'))) {
      throw new BadRequestException('Live tracking is not switched on for this company.');
    }
  }

  // One-time set-password link for welcome/resend emails: only the SHA-256 of the token is stored (same
  // hashing and /reset-password/:token flow as forgot-password, see AuthService.resetPassword) with a 7-day expiry.
  private async issueSetPasswordLink(
    userId: string,
    organizationId: string,
  ): Promise<string> {
    const rawToken = crypto.randomBytes(32).toString('hex');
    await this.scopedPrisma.user.updateMany({
      where: { id: userId, organizationId },
      data: {
        resetPasswordToken: crypto
          .createHash('sha256')
          .update(rawToken)
          .digest('hex'),
        resetPasswordExpires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });
    return `${frontendUrl()}/reset-password/${rawToken}`;
  }

  // ADMIN/HR only (enforced in the controller) — sends to personalEmail,
  // the same address the original welcome email went to (see create()),
  // not the login email: personalEmail is the one address that's guaranteed
  // to exist and stays reachable even after the employee has resigned. The
  // original password can't literally be "resent" since it's hashed
  // immediately and never stored in plaintext, so this issues a fresh one
  // and invalidates the old one, same generation path as create().
  // For someone with no email (or no personal email on file) there is nowhere to send a link, so HR gets a fresh one-time password to
  // pass on in person. They must change it at their next sign-in. Shown once; never stored in the clear.
  async resetPassword(id: string, actor: Actor & { id: string; role: Role }, organizationId: string) {
    const employee = await this.findByIdOrThrow(id, organizationId);
    if (id === actor.id) {
      throw new BadRequestException('Use Change password in your own profile to change your own password.');
    }
    if (employee.role === Role.ADMIN && actor.role !== Role.ADMIN) {
      throw new ForbiddenException('Only an Admin can reset an Admin account\'s password.');
    }
    const temporaryPassword = generatePolicyPassword();
    const hashedPassword = await bcrypt.hash(temporaryPassword, SALT_ROUNDS);
    await this.scopedPrisma.user.updateMany({
      where: { id, organizationId },
      data: { password: hashedPassword, mustChangePassword: true, failedLoginAttempts: 0, lockedUntil: null },
    });
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'EMPLOYEE_PASSWORD_RESET_BY_HR',
      module: 'EMPLOYEE',
      organizationId,
      targetId: id,
      details: { employeeId: employee.employeeId },
    });
    return { temporaryPassword, employeeId: employee.employeeId };
  }

  // New one-time passwords for several people at once, returned ONCE so HR can hand them out as a sheet. Everyone
  // changes theirs at first sign-in. Skipped, with a reason: the caller's own record, an Admin when the caller is not
  // one, and anyone who has left. Passwords are stored hashed and are never kept in readable form.
  async bulkResetPasswords(ids: string[], actor: Actor & { id: string; role: Role }, organizationId: string) {
    const people = await this.scopedPrisma.user.findMany({
      where: { organizationId, id: { in: [...new Set(ids)] } },
      select: { id: true, employeeId: true, name: true, email: true, role: true, isActive: true },
    });
    const credentials: { employeeId: string; name: string; temporaryPassword: string; loginEmail: string | null }[] = [];
    const skipped: { employeeId: string; name: string; reason: string }[] = [];
    const todo = people.filter((p) => {
      const reason =
        p.id === actor.id ? 'Your own password is changed from your profile.'
        : p.role === Role.ADMIN && actor.role !== Role.ADMIN ? 'Only an Admin can reset an Admin account.'
        : !p.isActive ? 'This person is no longer active.'
        : null;
      if (reason) skipped.push({ employeeId: p.employeeId, name: p.name, reason });
      return !reason;
    });
    // Hashing is the slow part, so a few at a time.
    for (let i = 0; i < todo.length; i += 8) {
      await Promise.all(
        todo.slice(i, i + 8).map(async (p) => {
          const temporaryPassword = generatePolicyPassword();
          const hashedPassword = await bcrypt.hash(temporaryPassword, SALT_ROUNDS);
          await this.scopedPrisma.user.updateMany({
            where: { id: p.id, organizationId },
            data: { password: hashedPassword, mustChangePassword: true, failedLoginAttempts: 0, lockedUntil: null },
          });
          credentials.push({
            employeeId: p.employeeId,
            name: p.name,
            temporaryPassword,
            loginEmail: p.email.endsWith('.invalid') ? null : p.email,
          });
        }),
      );
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'EMPLOYEE_PASSWORDS_BULK_RESET',
      module: 'EMPLOYEE',
      organizationId,
      targetId: actor.id,
      details: { count: credentials.length, employeeIds: credentials.map((c) => c.employeeId) },
    });
    credentials.sort((a, b) => a.employeeId.localeCompare(b.employeeId, undefined, { numeric: true }));
    const missing = ids.length - people.length;
    return { credentials, skipped, notFound: Math.max(0, missing) };
  }

  // A credentials sheet (Excel/PDF) was downloaded - kept in the audit trail so there is a record of who held the passwords.
  async logCredentialsExport(count: number, source: string | undefined, actor: Actor & { id: string }, organizationId: string) {
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'CREDENTIALS_SHEET_DOWNLOADED',
      module: 'EMPLOYEE',
      organizationId,
      targetId: actor.id,
      details: { count, source: source ?? 'directory' },
    });
    return { logged: true };
  }

  async resendCredentials(id: string, organizationId: string) {
    const employee = await this.findByIdOrThrow(id, organizationId);
    const personalEmail = (
      employee.personalData as Record<string, unknown> | null
    )?.personalEmail;
    if (typeof personalEmail !== 'string' || !personalEmail) {
      throw new ConflictException(
        'This employee has no personal email on file yet.',
      );
    }

    const generatedPassword = generatePolicyPassword();
    const hashedPassword = await bcrypt.hash(generatedPassword, SALT_ROUNDS);

    await this.scopedPrisma.user.updateMany({
      where: { id, organizationId },
      data: { password: hashedPassword, mustChangePassword: true },
    });

    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { companyName: true },
    });
    const companyName = org?.companyName || 'the company';
    const setPasswordUrl = await this.issueSetPasswordLink(id, organizationId);
    const fallbackHtml = welcomeEmailHtml({
      companyName,
      name: employee.name,
      employeeId: employee.employeeId,
      email: employee.email,
      setPasswordUrl,
    });
    const rendered = await this.emailTemplatesService.renderOccasion(
      organizationId,
      'LOGIN_CREDENTIALS_RESENT',
      {
        employeeName: employee.name,
        companyName,
        employeeId: employee.employeeId,
        email: employee.email,
        setPasswordUrl,
        loginUrl: `${frontendUrl()}/login`,
      },
      {
        subject: `Your ${companyName} HRMS login credentials`,
        html: fallbackHtml,
      },
      { brandId: employee.brandId },
    );
    const sent = await this.emailService.send({
      organizationId,
      to: personalEmail,
      subject: rendered.subject,
      html: rendered.html,
    });

    // The new password and set-password link exist either way; emailSent says whether the mail actually left, so the
    // caller no longer reports "sent" for a message the mail provider refused.
    return { success: true, emailSent: !sent.dryRun, sentTo: personalEmail };
  }

  // Row-level isolation, same as the original release's bulkCreateEmployees —
  // one bad row (duplicate email, missing name) doesn't abort the rest of
  // the sheet. Reuses create() so seat limits, employeeId generation, and
  // role defaults all stay in exactly one place.
  //
  // Rows arrive untyped (BulkEmployeeRowDto only enforces they're present,
  // same pattern as ImportRowDto/BulkImportHolidaysDto) specifically so a
  // single malformed row — missing name, unparsable email — lands in
  // `failed` below instead of class-validator's ValidateNested rejecting
  // the *entire* batch with a 400 before any row-level logic ever runs,
  // which would defeat the fail-but-continue contract this method promises.
  async bulkCreate(
    rows: Array<{
      name?: unknown;
      email?: unknown;
      designation?: unknown;
      contactNumber?: unknown;
      gender?: unknown;
      joiningDate?: unknown;
      selfieAtPunch?: unknown;
      attendanceMethod?: unknown;
      personalEmail?: unknown;
      department?: unknown;
      employeeCategory?: unknown;
      workLocation?: unknown;
      company?: unknown;
      reportingManager?: unknown;
      dateOfBirth?: unknown;
      employeeCode?: unknown;
      role?: unknown;
      employeeType?: unknown;
      liveTracking?: unknown;
      overtime?: unknown;
      customFields?: unknown;
    }>,
    actor: Actor & { id: string; role: Role },
    organizationId: string,
    // Batch-level choice (default true) — see BulkCreateEmployeesDto.
    // Every row is still created and gets a generated password regardless;
    // this only controls whether create() also fires the welcome email.
    sendWelcomeEmail: boolean = true,
    // true: check every row and create nothing (the import dialog's first step).
    dryRun: boolean = false,
    // true: rows missing required details are imported with them blank; each row reports what is missing.
    allowIncomplete: boolean = false,
  ) {
    // The company's own calendar day, for the date-of-birth checks below.
    const todayForRows = await orgToday(this.scopedPrisma, organizationId);
    const ready: { name: string; email: string; missing: string[]; row: unknown }[] = [];
    // In a check-only run, the same email / phone / code twice in the file is caught here.
    const seenEmails = new Set<string>();
    const seenPhones = new Set<string>();
    const created: {
      employeeId: string;
      name: string;
      email: string;
      generatedPassword: string;
      missing: string[];
    }[] = [];
    const failed: { row: unknown; error: string }[] = [];

    // Excel is a human-editable file, so department/employeeCategory/
    // employeeType are matched by NAME against the org's actual lists here
    // (not the internal ids/values the manual form's Selects submit) —
    // resolved once up front rather than per row, since every row in a
    // batch is checked against the same org-wide lists.
    // The Company column is read only when sister companies is switched on; otherwise it is ignored.
    // A Live tracking column asking for Yes needs the feature on for the company - refused up front, before any row is created.
    if (rows.some((r) => wantsTracking(asString(r.liveTracking)))) await this.assertMayTrack(actor, organizationId);
    const brandsOn = await sisterCompaniesOn(organizationId);
    // The company's own fields, read now so a field made compulsory later is enforced on the very next upload.
    const customDefs = (await featureEnabledFor(organizationId, 'feature.custom_fields')) && !(await disabledModulesOf(organizationId)).has('module.org_custom_fields')
      ? ((await this.scopedPrisma.customFieldDefinition.findMany({ where: { organizationId, isActive: true } })) as unknown as FieldDef[])
      : [];
    const allowNoEmail = readLoginPolicy(
      (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { policies: true } }))?.policies,
    ).allowNoEmail;
    const [departments, workLocationItems, _employeeCategoryItems, org, brandItems] =
      await Promise.all([
        this.scopedPrisma.department.findMany({
          where: { organizationId },
          select: { id: true, name: true },
        }),
        this.scopedPrisma.workLocation.findMany({
          where: { organizationId },
          select: { id: true, name: true },
        }),
        this.scopedPrisma.orgListItem.findMany({
          where: { organizationId, type: OrgListType.EMPLOYEE_CATEGORY },
          select: { name: true },
        }),
        this.scopedPrisma.organization.findFirst({
          where: { id: organizationId },
          select: {
            customEmployeeTypes: true,
            inactiveBuiltinEmployeeTypes: true,
            name: true,
            companyName: true,
          },
        }),
        this.scopedPrisma.companyBrand.findMany({
          where: { organizationId },
          select: { id: true, name: true, isActive: true, isDefault: true, employeeIdFormat: true },
        }),
      ]);
    // The organization-wide employee ID format: governs everyone whose company has no ID series of its own.
    const orgIdFormat = ((await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { documentNumbering: true } }))
      ?.documentNumbering as Record<string, { format?: string }> | null)?.employeeId?.format;
    // The same code twice in one sheet: the second row is refused up front, with a clear message.
    const codeCount = new Map<string, number>();
    for (const r of rows) {
      const c = asString(r.employeeCode).trim();
      if (c) codeCount.set(c, (codeCount.get(c) ?? 0) + 1);
    }
    const customEmployeeTypes =
      (org?.customEmployeeTypes as
        { value: string; label: string; isActive?: boolean }[] | null) ?? [];
    const inactiveBuiltins = org?.inactiveBuiltinEmployeeTypes ?? [];
    // Same "active" definition useEmployeeTypes()/EmployeeTypesService.findAll
    // use — built-ins minus any this org deactivated, plus active custom ones.
    const activeEmployeeTypes = [
      ...DEFAULT_EMPLOYEE_TYPES.filter(
        (t) => !inactiveBuiltins.includes(t.value),
      ),
      ...customEmployeeTypes.filter((t) => t.isActive ?? true),
    ];
    const validRoles = Object.values(Role);

    // Bounded concurrency — create()'s employeeId allocation is already
    // safe under concurrent callers (a row-locked counter, see
    // EmployeeIdService.generate's SELECT ... FOR UPDATE), so several
    // rows in flight at once just overlaps each row's independent work
    // (bcrypt hashing, etc.) instead of a fully sequential loop.
    // The people a row can name as the reporting manager (looked up once for the whole file).
    const managerCandidates = (
      await this.scopedPrisma.user.findMany({
        where: { organizationId, isActive: true },
        select: { id: true, employeeId: true, name: true, email: true },
      })
    ).map((m) => ({ ...m, email: m.email ?? '' }));

    const tick = trackProgress(rows.length);
    await mapWithConcurrency(rows, 5, async (row) => {
      tick();
      const name = asString(row.name).trim();
      // Same normalization as the DTOs' @NormalizeEmail (trim + lowercase).
      const email = normalizeEmail(asString(row.email));
      const designation = asString(row.designation).trim();
      const contactNumber = asString(row.contactNumber).trim();
      const genderInput = asString(row.gender).trim();
      const joiningDate = asString(row.joiningDate).trim();
      const personalEmail = normalizeEmail(asString(row.personalEmail));
      const departmentName = asString(row.department).trim();
      const workLocationName = asString(row.workLocation).trim();
      const companyName = asString(row.company).trim();
      const roleInput = asString(row.role).trim();
      const employeeTypeInput = asString(row.employeeType).trim();
      const liveTrackingInput = asString(row.liveTracking).trim().toLowerCase();
      // Optional Yes / No: overtime for this person (overrides rule sets); blank = follow the rule sets and company policy.
      const overtimeInput = asString(row.overtime).trim().toLowerCase();
      if (overtimeInput && !['yes', 'y', 'true', '1', 'on', 'no', 'n', 'false', '0', 'off'].includes(overtimeInput)) {
        failed.push({ row, error: 'Overtime must be Yes, No or blank.' });
        return;
      }

      if (!name) {
        failed.push({ row, error: 'Name is required.' });
        return;
      }
      // Required details this row does not have: a failure normally, but with allowIncomplete the row is imported without them and the
      // list says what to add later. A value that IS given but wrong still fails below.
      const missing: string[] = [];
      const missingProps = new Set<string>();
      const lacks = (label: string, prop: string | null = null): boolean => {
        if (!allowIncomplete) return false;
        missing.push(label);
        if (prop) missingProps.add(prop);
        return true;
      };
      if (email ? !isEmail(email) : !allowNoEmail) {
        failed.push({ row, error: 'A valid email is required.' });
        return;
      }
      if (joiningDate && !isDateString(joiningDate)) {
        failed.push({
          row,
          error: 'Joining date must be a valid date (DD-MM-YYYY).',
        });
        return;
      }
      if (!joiningDate && !lacks('Joining date (set to today)')) {
        failed.push({ row, error: 'Joining date is required.' });
        return;
      }
      // Matches the manual "Add Employee" form's own required Gender field
      // — feeds LeaveType.applicableGenders eligibility, which has no other
      // way to be set at creation time. Accepts either the raw enum value
      // (MALE/FEMALE/OTHER/PREFER_NOT_TO_SAY) or its display label.
      if (!genderInput && !lacks('Gender')) {
        failed.push({ row, error: 'Gender is required.' });
        return;
      }
      const gender = genderInput ? GENDER_LABELS.get(genderInput.toLowerCase()) : undefined;
      if (genderInput && !gender) {
        failed.push({
          row,
          error: `Gender "${genderInput}" is not valid. Use one of: Male, Female, Other, Prefer not to say.`,
        });
        return;
      }
      const selfieInput = asString(row.selfieAtPunch).trim();
      const selfieRequirement = selfieInput
        ? SELFIE_LABELS.get(selfieInput.toLowerCase())
        : SelfieRequirement.DEFAULT;
      if (!selfieRequirement) {
        failed.push({
          row,
          error: `Selfie at Punch "${selfieInput}" is not valid. Use one of: Company setting, Required, Not required (or leave blank).`,
        });
        return;
      }
      const attendanceInput = asString(row.attendanceMethod).trim();
      const attendanceMethod = attendanceInput
        ? ATTENDANCE_METHOD_LABELS.get(attendanceInput.toLowerCase())
        : AttendanceMethod.DEFAULT;
      if (!attendanceMethod) {
        failed.push({
          row,
          error: `Attendance method "${attendanceInput}" is not valid. Use one of: Company setting, Mobile app, Biometric device, Both (or leave blank).`,
        });
        return;
      }
      // Mirrors the manual "Add Employee" form's required fields (personal email is optional where the company
      // allows people with no email) — personalEmail is also what makes the welcome email
      // actually go out for bulk-imported rows (it was previously never
      // collected, so bulk-imported employees never got one).
      if (personalEmail && !isEmail(personalEmail)) {
        failed.push({ row, error: 'A valid personal email is required.' });
        return;
      }
      if (!personalEmail && !allowNoEmail && !lacks('Personal email', 'personalEmail')) {
        failed.push({ row, error: 'A valid personal email is required.' });
        return;
      }
      if (!departmentName && !lacks('Department')) {
        failed.push({ row, error: 'Department is required.' });
        return;
      }
      const department = departmentName ? departments.find(
        (d) => d.name.toLowerCase() === departmentName.toLowerCase(),
      ) : undefined;
      if (departmentName && !department) {
        failed.push({
          row,
          error: `Department "${departmentName}" not found.`,
        });
        return;
      }
      if (!designation && !lacks('Designation')) {
        failed.push({ row, error: 'Designation is required.' });
        return;
      }
      if (!workLocationName && !lacks('Work location')) {
        failed.push({ row, error: 'Work location is required.' });
        return;
      }
      const workLocation = workLocationName ? workLocationItems.find(
        (l) => l.name.toLowerCase() === workLocationName.toLowerCase(),
      ) : undefined;
      if (workLocationName && !workLocation) {
        failed.push({
          row,
          error: `Work location "${workLocationName}" not found.`,
        });
        return;
      }
      // The optional Company column: matched by name against the active companies. Blank = the default company, if any.
      const company = companyName && brandsOn
        ? brandItems.find((b) => b.isActive && b.name.toLowerCase() === companyName.toLowerCase())
        : undefined;
      // The main company itself (the organization, not a sister company): by its own name, or the import dialog's "Main company" choice.
      // Such a person belongs to no sister company and takes the organization-wide employee ID series.
      const wantsMain = !!companyName && brandsOn && !company
        && (companyName === MAIN_COMPANY_KEY || [org?.companyName, org?.name].some((n) => !!n && n.trim().toLowerCase() === companyName.toLowerCase()));
      if (companyName && brandsOn && !company && !wantsMain) {
        failed.push({ row, error: `Company "${companyName}" not found or inactive.` });
        return;
      }
      // The optional Employee code column: kept exactly as written. It must fit the ID format of the row's company; a row with no company
      // takes the company whose ID format the code fits (a code that fits none, or more than one, is refused).
      const employeeCode = asString(row.employeeCode).trim();
      let rowBrandId: string | null | undefined = wantsMain ? null : company?.id;
      if (employeeCode) {
        const fits = (format: string | null | undefined) => (format ? codeFitsFormat(format, employeeCode) : !orgIdFormat || codeFitsFormat(orgIdFormat, employeeCode));
        if ((codeCount.get(employeeCode) ?? 0) > 1) {
          failed.push({ row, error: `Employee code ${employeeCode} appears more than once in this file.` });
          return;
        }
        if (wantsMain) {
          if (!fits(null)) {
            failed.push({ row, error: `Employee code ${employeeCode} does not fit the main company's ID format (${orgIdFormat}).` });
            return;
          }
        } else if (company) {
          const own = company.employeeIdFormat;
          if (!fits(own)) {
            failed.push({ row, error: `Employee code ${employeeCode} does not fit ${company.name}'s ID format (${own || orgIdFormat}).` });
            return;
          }
        } else {
          const hits = brandsOn ? brandItems.filter((b) => b.isActive && b.employeeIdFormat && codeFitsFormat(b.employeeIdFormat, employeeCode)) : [];
          if (hits.length > 1) {
            failed.push({ row, error: `Employee code ${employeeCode} fits more than one company (${hits.map((b) => b.name).join(', ')}). Add the Company for this row.` });
            return;
          }
          if (hits.length === 1) {
            rowBrandId = hits[0].id;
          } else if (fits(null)) {
            // Fits the organization-wide format: the default company when it uses that format, else the organization itself.
            const def = brandsOn ? brandItems.find((b) => b.isActive && b.isDefault) : undefined;
            rowBrandId = def && !def.employeeIdFormat ? def.id : null;
          } else {
            failed.push({ row, error: `Employee code ${employeeCode} does not fit any company's ID format.` });
            return;
          }
        }
      }
      // The old label-only Employee Category is retired: a column for it in an old file is ignored.
      if (!roleInput && !lacks('Role (set to Employee)')) {
        failed.push({ row, error: 'Role is required.' });
        return;
      }
      const role = roleInput ? validRoles.find(
        (r) => r.toLowerCase() === roleInput.toLowerCase(),
      ) : Role.EMPLOYEE;
      if (roleInput && !role) {
        failed.push({
          row,
          error: `Role "${roleInput}" is not valid. Use one of: ${validRoles.join(', ')}.`,
        });
        return;
      }
      if (!employeeTypeInput && !lacks('Employee category (set to Permanent)')) {
        failed.push({ row, error: 'Employee category is required.' });
        return;
      }
      const employeeType = employeeTypeInput ? activeEmployeeTypes.find(
        (t) =>
          t.value.toLowerCase() === employeeTypeInput.toLowerCase() ||
          t.label.toLowerCase() === employeeTypeInput.toLowerCase(),
      ) : { value: 'permanent' };
      if (employeeTypeInput && !employeeType) {
        failed.push({
          row,
          error: `Employee category "${employeeTypeInput}" not found.`,
        });
        return;
      }

      // The Add Employee form requires a contact number, so a row without one is refused here too.
      if (!contactNumber && !lacks('Contact number', 'contactNumber')) {
        failed.push({ row, error: 'Contact number is required.' });
        return;
      }
      // Who the person reports to: by employee code, login email or a unique full name. Required for everyone but an Admin (the Add
      // Employee form's rule). Someone created in this same file cannot be named here yet.
      const managerInput = asString(row.reportingManager).trim();
      let reportingManagerId: string | undefined;
      if (managerInput) {
        const key = managerInput.toLowerCase();
        const hits = managerCandidates.filter((m) => m.employeeId.toLowerCase() === key || m.email.toLowerCase() === key);
        const byName = hits.length ? hits : managerCandidates.filter((m) => m.name.toLowerCase() === key);
        if (byName.length === 0) {
          failed.push({ row, error: `Reporting manager "${managerInput}" not found. Use their employee code or email.` });
          return;
        }
        if (byName.length > 1) {
          failed.push({ row, error: `More than one person is named "${managerInput}": use their employee code or email.` });
          return;
        }
        reportingManagerId = byName[0].id;
      } else if (role !== Role.ADMIN && !lacks('Reporting manager')) {
        failed.push({ row, error: 'Reporting manager is required (their employee code or email).' });
        return;
      }
      // The optional date of birth: a real date, not in the future, and at least the minimum working age (the profile form's own rules).
      const dateOfBirth = asString(row.dateOfBirth).trim();
      if (dateOfBirth) {
        try {
          assertValidDates({ dateOfBirth }, todayForRows);
        } catch (err) {
          failed.push({ row, error: err instanceof Error ? err.message.replace(/ \(DD-MM-YYYY\)\.?$/, '.') : 'Date of birth is not valid.' });
          return;
        }
      }
      const givenCustom = (row.customFields ?? {}) as Record<string, unknown>;
      const customValues: Record<string, string | number | boolean> = {};
      for (const def of customDefs) {
        const typed = asString(givenCustom[def.key]).trim();
        if (!typed && def.required && lacks(def.label)) continue;
        let value: unknown = typed;
        if (typed && def.type === 'CHECKBOX') value = ['yes', 'y', 'true', '1'].includes(typed.toLowerCase()) ? true : ['no', 'n', 'false', '0'].includes(typed.toLowerCase()) ? false : typed;
        if (typed && def.type === 'DROPDOWN') value = ((def.options ?? []) as string[]).find((o) => o.toLowerCase() === typed.toLowerCase()) ?? typed;
        // A blank checkbox is "not ticked".
        const checked = checkValue(def, value);
        if ('error' in checked) {
          failed.push({ row, error: checked.error });
          return;
        }
        if (checked.value !== null) customValues[def.key] = checked.value;
      }
      const dto = {
        name,
        email: email || undefined,
        personalEmail: personalEmail || undefined,
        ...(dateOfBirth ? { dateOfBirth } : {}),
        departmentId: department?.id,
        workLocationId: workLocation?.id,
        brandId: rowBrandId,
        designation,
        employeeCategory: '',
        contactNumber: contactNumber ? formatIndianMobile(contactNumber) : '',
        gender,
        joiningDate: joiningDate || undefined,
        ...(reportingManagerId ? { reportingManagerId } : {}),
        selfieRequirement,
        attendanceMethod,
        role,
        employeeType: employeeType?.value ?? 'permanent',
        ...(wantsTracking(liveTrackingInput) ? { fieldTrackingEnabled: true } : {}),
        ...(overtimeInput ? { overtimeEligibility: wantsTracking(overtimeInput) ? ('ELIGIBLE' as const) : ('NOT_ELIGIBLE' as const) } : {}),
      };
      // The same field rules the form's API enforces (name pattern and length, phone and email formats, lengths): an imported
      // row is held to exactly what a person typing it into the form would be.
      // A detail left blank on purpose (allowIncomplete) is not a field error: only the other fields are held to the form's rules.
      const problems = validateSync(plainToInstance(CreateEmployeeDto, dto), { whitelist: false })
        .filter((p) => !(missingProps.has(p.property) || (!dto[p.property as keyof typeof dto] && missing.length > 0)));
      if (problems.length > 0) {
        failed.push({ row, error: problems.flatMap((p) => Object.values(p.constraints ?? {}))[0] ?? 'A field is not valid.' });
        return;
      }

      if (dryRun) {
        try {
          if (email) {
            if (seenEmails.has(email)) throw new ConflictException('This email appears more than once in the file.');
            seenEmails.add(email);
            if (await this.usersService.findByEmail(email)) throw new ConflictException('An account with this email already exists.');
          }
          const phone = asString(row.contactNumber).trim();
          if (phone) {
            if (seenPhones.has(phone)) throw new ConflictException('This contact number appears more than once in the file.');
            seenPhones.add(phone);
          }
          await this.assertContactNumberUnique(dto.contactNumber, organizationId);
          if (employeeCode && (await this.scopedPrisma.user.findFirst({ where: { organizationId, employeeId: employeeCode }, select: { id: true } }))) {
            throw new ConflictException(`Employee code ${employeeCode} is already in use.`);
          }
          ready.push({ name, email, missing, row });
        } catch (err) {
          failed.push({ row, error: err instanceof Error ? err.message : 'This row could not be checked.' });
        }
        return;
      }

      try {
        const { employee, generatedPassword } = await this.create(
          dto as unknown as CreateEmployeeDto,
          actor,
          organizationId,
          { sendWelcomeEmail, prepareHiringLetters: false, ...(employeeCode ? { employeeCode } : {}) },
        );
        if (Object.keys(customValues).length > 0) {
          await this.scopedPrisma.user.updateMany({ where: { id: employee.id, organizationId }, data: { customFields: customValues } });
        }
        created.push({
          employeeId: employee.employeeId,
          name: employee.name,
          email: employee.email,
          generatedPassword,
          missing,
        });
      } catch (err) {
        failed.push({
          row,
          error: err instanceof Error ? err.message : 'Unknown error',
        });
      }
    });

    if (dryRun) {
      // The plan's employee limit, for the rows that passed: said before anything is created.
      let limitError: string | null = null;
      if (ready.length > 0) {
        try {
          await assertEmployeeRoom(organizationId, ready.length);
        } catch (err) {
          limitError = err instanceof Error ? err.message : 'The plan\'s employee limit would be passed.';
        }
      }
      return { dryRun: true, ready, created: [], failed, limitError };
    }
    return { created, failed };
  }

  // The directory list is open to every role, so someone who is not HR/Admin sees only the public directory fields of
  // a colleague - never their personal data (date of birth, address, family, CTC, bank/ID numbers, document links) or
  // phone number. A person's own row, and anything HR/Admin asks for, is complete.
  private forViewer<T extends Record<string, unknown>>(
    safe: T,
    rowId: string,
    actor: Actor,
  ): T {
    if (actor.role === Role.ADMIN || actor.role === Role.HR) return safe;
    if (rowId === actor.id) return safe;
    const { personalData, contactNumber: _contactNumber, ...rest } = safe;
    // Only the "profile complete" flag the directory column shows.
    const completed = !!(personalData as Record<string, unknown> | null)
      ?.profileCompleted;
    return {
      ...rest,
      personalData: { profileCompleted: completed },
      contactNumber: null,
    } as unknown as T;
  }

  // The company's default probation length, in months (Organization Settings > Policies; 6 when not set).
  private async probationMonths(organizationId: string): Promise<number> {
    const org = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { policies: true } });
    return probationMonthsOf((org?.policies as { defaultProbationMonths?: unknown } | null)?.defaultProbationMonths);
  }

  // Everyone currently on probation (or an extended one), with days left to the end date and how urgent the decision
  // is, most urgent first - the Probation Tracker. ADMIN/HR see the whole organization; a MANAGER only their department.
  async probationTracker(actor: Actor, organizationId: string) {
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const today = todayInOrgTz(org?.timezone ?? 'Asia/Kolkata');
    const months = await this.probationMonths(organizationId);
    // A department head (MANAGER, or HR heading departments) sees only the people they look after.
    const scope = await reviewerScope(this.scopedPrisma, actor, organizationId);
    const rows = await this.scopedPrisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        employmentStatus: { in: ['PROBATION', 'EXTENDED_PROBATION'] },
        // Not someone who is leaving: there is no probation decision left to take.
        exitDate: null,
        ...(scope && { id: { in: scope } }),
      },
      select: {
        id: true,
        employeeId: true,
        name: true,
        designation: true,
        joiningDate: true,
        probationEndDate: true,
        profileImage: true,
        employmentStatus: true,
        department: { select: { name: true } },
        reportingManager: { select: { id: true, name: true } },
      },
    });
    return rows
      .map((r) => {
        // No end date saved yet: show the expected one (joining date + the company's probation length) so the list is never blank.
        const joined = r.joiningDate.toISOString().slice(0, 10);
        const estimated = !r.probationEndDate;
        const effectiveEnd = r.probationEndDate ?? addMonthsYmd(joined, months);
        const daysLeft = probationDaysLeft(today, effectiveEnd);
        return {
          id: r.id,
          employeeId: r.employeeId,
          name: r.name,
          profileImage: r.profileImage ?? null,
          designation: r.designation,
          department: r.department?.name ?? '',
          joiningDate: r.joiningDate.toISOString().slice(0, 10),
          probationEndDate: effectiveEnd,
          estimated,
          extended: r.employmentStatus === 'EXTENDED_PROBATION',
          reportingManager: r.reportingManager?.name ?? null,
          daysLeft,
          bucket: probationBucket(daysLeft),
        };
      })
      .sort(compareProbation);
  }

  // The company's reporting tree for the Org Chart: current employees only (no one who has left), with just the
  // fields a chart needs - name, designation, department and who they report to. Open to every role, like the
  // employee list behind Reporting Structure. Besides those, only the profile photo (signed, the same one the employee
  // list already returns to every role) so the chart can show faces; nothing else personal is included.
  async orgChart(organizationId: string) {
    const rows = await this.scopedPrisma.user.findMany({
      where: {
        organizationId,
        isActive: true,
        employmentStatus: { notIn: EXIT_STATUSES },
      },
      select: {
        id: true,
        employeeId: true,
        name: true,
        designation: true,
        reportingManagerId: true,
        profileImage: true,
        department: { select: { name: true } },
      },
    });
    return buildOrgChart(
      rows.map((r) => ({
        id: r.id,
        employeeId: r.employeeId,
        name: r.name,
        designation: r.designation,
        department: r.department?.name ?? '',
        reportingManagerId: r.reportingManagerId,
        profileImage: r.profileImage
          ? signProfilePhotoLink(organizationId, r.profileImage)
          : null,
      })),
    );
  }

  async findAll(
    query: ListEmployeesQueryDto,
    actor: Actor,
    organizationId: string,
  ) {
    // "My Team" (?myTeam=true): the caller's reporting chain (their direct reports and everyone below them). For a
    // MANAGER it replaces the department scope; for ADMIN/HR (otherwise unfiltered) it narrows the full list to
    // their own reports. Anyone else is unaffected.
    const teamIds =
      query.myTeam &&
      (actor.role === Role.MANAGER ||
        actor.role === Role.HR ||
        actor.role === Role.ADMIN) &&
      actor.id
        ? collectReportingChain(
            actor.id,
            await this.scopedPrisma.user.findMany({
              where: { organizationId },
              select: { id: true, reportingManagerId: true, additionalReportingManagerIds: true },
            }),
          )
        : null;
    // Everyone else a department head (MANAGER, or HR heading departments) lists is the people they look after
    // (see reviewerScope); a picked department only narrows that.
    const scope =
      teamIds || actor.role === Role.EMPLOYEE
        ? null
        : await reviewerScope(this.scopedPrisma, actor, organizationId);
    const ids = teamIds ?? scope;
    const departmentId = teamIds ? undefined : query.department;
    const where = {
      organizationId,
      ...(ids && { id: { in: ids } }),
      ...(departmentId && { departmentId }),
      ...(employeeDirectoryScope(actor) && { AND: [employeeDirectoryScope(actor)] as object[] }),
      ...(query.role && { role: query.role }),
      // A manager's My Team lists only people who still work for them: inactive (exited or deactivated) employees under them are
      // not shown. HR and Admin keep the full list and can still filter on it.
      ...(query.myTeam && actor.role === Role.MANAGER
        ? { isActive: true }
        : query.isActive !== undefined && { isActive: query.isActive }),
      ...(query.search && {
        OR: [
          { name: { contains: query.search, mode: 'insensitive' as const } },
          { email: { contains: query.search, mode: 'insensitive' as const } },
          {
            employeeId: {
              contains: query.search,
              mode: 'insensitive' as const,
            },
          },
        ],
      }),
    };

    const [rows, total] = await Promise.all([
      this.scopedPrisma.user.findMany({
        where,
        include: { workLocation: WORK_LOCATION_SELECT },
        skip: skip(query.page, query.limit),
        take: query.limit,
        orderBy: query.sortBy
          ? [
              { [query.sortBy]: query.sortOrder ?? 'asc' },
              // Unique tiebreak keeps pagination stable on duplicate values.
              { id: 'asc' as const },
            ]
          : EMPLOYEE_ORDER_BY,
      }),
      this.scopedPrisma.user.count({ where }),
    ]);

    // Admin/HR see, per employee, how many uploaded documents are waiting for review or were rejected, so the directory can show a
    // profile as "In review". An HR/Admin colleague's documents are for an Admin only (the same tier as their Documents tab).
    let review = new Map<string, DocumentReview>();
    if (actor.role === Role.ADMIN || actor.role === Role.HR) {
      const reviewable = rows.filter((r) => actor.id === r.id || actor.role === Role.ADMIN || !(r.role === Role.ADMIN || r.role === Role.HR));
      if (reviewable.length > 0) {
        review = summarizeDocumentReview(
          await this.scopedPrisma.employeeDocument.findMany({
            where: { organizationId, employeeId: { in: reviewable.map((r) => r.id) }, category: 'DOCUMENT', status: { in: ['PENDING', 'REJECTED'] } },
            select: { employeeId: true, status: true },
          }),
        );
      }
    }

    const shifts = actor.role === Role.EMPLOYEE ? null : await this.shiftsFor(rows, organizationId);

    return {
      data: rows.map((r) => ({
        ...(actor.role === Role.EMPLOYEE && r.id !== actor.id
          ? slimForEmployeeViewer(this.forViewer(toSafe(r, maskFor(actor, r.id)), r.id, actor))
          : this.forViewer(toSafe(r, maskFor(actor, r.id)), r.id, actor)),
        ...(review.has(r.id) ? { documentReview: review.get(r.id) } : {}),
        ...(shifts?.has(r.id) ? { shift: shifts.get(r.id) } : {}),
      })),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  // Each person's shift for the directory: its name and timings, worked out exactly as attendance does (a rule naming the
  // person, else a gender rule, else their department's shift / work schedule, else the company default).
  private async shiftsFor(
    rows: { id: string; gender: Gender | null; departmentId: string | null; workScheduleId?: string | null }[],
    organizationId: string,
  ): Promise<Map<string, { name: string; startTime: string; endTime: string; flexible: boolean }>> {
    const deptIds = [...new Set(rows.map((r) => r.departmentId).filter((d): d is string => !!d))];
    const ownIds = [...new Set(rows.map((r) => r.workScheduleId).filter((d): d is string => !!d))];
    const ownSchedules = new Map(
      (ownIds.length ? await this.scopedPrisma.workSchedule.findMany({ where: { organizationId, id: { in: ownIds } } }) : []).map((w) => [w.id, w]),
    );
    const [departments, rules, org] = await Promise.all([
      this.scopedPrisma.department.findMany({
        where: { organizationId, id: { in: deptIds } },
        include: { workSchedule: { select: { name: true } } },
      }),
      this.scopedPrisma.shiftRule.findMany({ where: { organizationId, isActive: true } }),
      this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { attendancePayrollPrefs: true } }),
    ]);
    const byId = new Map(departments.map((d) => [d.id, d]));
    const prefs = org?.attendancePayrollPrefs as OrganizationAttendancePrefs | null;
    const out = new Map<string, { name: string; startTime: string; endTime: string; flexible: boolean }>();
    for (const r of rows) {
      const dept = r.departmentId ? byId.get(r.departmentId) ?? null : null;
      const own = r.workScheduleId ? ownSchedules.get(r.workScheduleId) ?? null : null;
      const picked = pickShiftRule(rules, { id: r.id, gender: r.gender, departmentId: r.departmentId });
      const rule = own && picked && !(picked.employeeIds ?? []).includes(r.id) ? null : picked;
      const cfg = resolveShiftConfig(shiftDepartmentFor(dept, { ...r, workSchedule: own }, rules), prefs);
      out.set(r.id, {
        name: rule?.name ?? own?.name ?? dept?.workSchedule?.name ?? (dept ? `${dept.name} shift` : 'Company default'),
        startTime: cfg.shiftStartTime,
        endTime: cfg.shiftEndTime,
        flexible: cfg.flexible === true,
      });
    }
    return out;
  }

  // One person's shift (for the full profile).
  async shiftOf(id: string, organizationId: string) {
    const person = await this.scopedPrisma.user.findFirst({
      where: { id, organizationId },
      select: { id: true, gender: true, departmentId: true, workScheduleId: true },
    });
    return person ? (await this.shiftsFor([person], organizationId)).get(person.id) ?? null : null;
  }

  async findOne(id: string, actor: Actor, organizationId: string) {
    const employee = await this.findByIdOrThrow(id, organizationId);
    if (
      actor.role !== Role.EMPLOYEE &&
      !(await inReviewerScope(this.scopedPrisma, actor, organizationId, employee.id))
    ) {
      throw new ForbiddenException(
        'You can only view employees who report to you.',
      );
    }
    // Personal data of another employee read by HR/ADMIN/MANAGER — record who looked at whom (never the values).
    if (actor.id && actor.id !== employee.id) {
      auditSensitive(
        this.privacyAudit,
        { id: actor.id, role: actor.role, organizationId },
        {
          action: 'PERSONAL_DATA_VIEWED',
          category: 'PERSONAL_DATA',
          targetUserId: employee.id,
          entity: 'User',
          entityId: employee.id,
        },
      );
    }
    // Names for the extra reporting managers, so the profile can show them without a second lookup.
    const extraIds = employee.additionalReportingManagerIds ?? [];
    const additionalReportingManagers = extraIds.length
      ? await this.scopedPrisma.user.findMany({
          where: { id: { in: extraIds }, organizationId },
          select: { id: true, name: true, employeeId: true },
        })
      : [];
    // The shift attendance applies to this person (name and timings), shown on their profile.
    const shift = (await this.shiftsFor([employee], organizationId)).get(employee.id);
    const safe = toSafe(employee, maskFor(actor, employee.id));
    if (actor.role === Role.MANAGER && actor.id !== employee.id && safe.personalData) {
      safe.personalData = withoutPrivateRecords(safe.personalData as Record<string, unknown>) as typeof safe.personalData;
    }
    return { ...safe, additionalReportingManagers, shift };
  }

  // A status picked from the company's own list (see organizations/employment-status-config.ts): a custom status is stored as the
  // built-in status it follows plus its key, so every rule below keeps reading the built-in one. Choosing a built-in status clears the
  // key. A built-in the company has switched off cannot be given to anyone new.
  private async applyChosenStatus(
    clean: UpdateEmployeeDto,
    before: { employmentStatus: EmploymentStatus; employmentStatusKey?: string | null },
    organizationId: string,
  ) {
    const key = clean.employmentStatusKey;
    const changesBuiltin = clean.employmentStatus !== undefined && clean.employmentStatus !== before.employmentStatus;
    if (key === undefined && !changesBuiltin) return;
    if (key === null || key === '') {
      clean.employmentStatusKey = null;
      return;
    }
    const org = await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { employmentStatusConfig: true } });
    const config = org?.employmentStatusConfig ?? {};
    if (key) {
      if (key === (before.employmentStatusKey ?? null)) {
        delete clean.employmentStatusKey; // unchanged: nothing to resolve
        return;
      }
      try {
        const chosen = resolveChosenStatus(config, key);
        clean.employmentStatus = chosen.employmentStatus;
        clean.employmentStatusKey = chosen.employmentStatusKey;
      } catch (err) {
        throw new BadRequestException((err as Error).message);
      }
      return;
    }
    if (isBuiltinSwitchedOff(config, clean.employmentStatus as string)) {
      throw new BadRequestException('That status is switched off for your company. Pick another status.');
    }
    clean.employmentStatusKey = null;
  }

  async update(
    id: string,
    dto: UpdateEmployeeDto,
    actor: Actor & { id: string; role: Role },
    organizationId: string,
  ) {
    const before = await this.findByIdOrThrow(id, organizationId);

    // An HR/Admin/Manager record is editable only by an Admin (or by the
    // employee themselves, via self-service My Profile) — HR managing HR
    // or Admin's data was an unintended gap the plain SelfOrRoles(ADMIN,
    // HR) guard on this route didn't close, since it only checks the
    // caller's own role, never the target's.
    if (
      actor.id !== id &&
      actor.role !== Role.ADMIN &&
      (before.role === Role.ADMIN || before.role === Role.HR)
    ) {
      throw new ForbiddenException(
        'Only an Admin can edit an HR or Admin employee record.',
      );
    }

    // reassignManagerId is a transient instruction (see its DTO comment),
    // never a persisted column — pulled off before anything below spreads
    // the rest of the payload into the Prisma write.
    const {
      reassignManagerId,
      effectiveDate,
      changeReason,
      isPromotion,
      fieldTrackingEnabled,
      ...updateFields
    } = dto;
    // Live tracking is applied through FieldTrackingService after the save, and only when it actually changes.
    const trackingChange =
      fieldTrackingEnabled !== undefined && fieldTrackingEnabled !== before.fieldTrackingEnabled ? fieldTrackingEnabled : undefined;
    if (trackingChange !== undefined) await this.assertMayTrack(actor, organizationId);
    // Department, designation, employee category and work location are required on every employee, so an edit
    // cannot blank one that is set (a blank sent for one that is already empty is a no-op).
    const requiredFields: [string, string][] = [
      ['departmentId', 'Department'],
      ['designation', 'Designation'],
      ['workLocationId', 'Work location'],
    ];
    const cleared = requiredFields.filter(([key]) => {
      const sent = (updateFields as Record<string, unknown>)[key];
      const existing = (before as unknown as Record<string, unknown>)[key];
      return (
        (sent === null || (typeof sent === 'string' && !sent.trim())) &&
        !!existing
      );
    });
    if (cleared.length > 0) {
      throw new BadRequestException(
        `${cleared.map(([, label]) => label).join(', ')} cannot be cleared.`,
      );
    }
    const blocked = lockedFieldAttempts(
      updateFields,
      before,
      actor.role,
    );
    if (blocked.length > 0) {
      throw new ForbiddenException(
        actor.role === Role.HR && blocked.every((f) => f === 'designation')
          ? 'Only an Admin can change Designation.'
          : `You are not allowed to change: ${blocked.join(', ')}. Ask HR or an Admin to update it.`,
      );
    }
    const clean = stripLockedFields(updateFields, actor.role);
    await this.applyChosenStatus(clean, before, organizationId);
    // Always-present: switching it on starts today unless a date is given; switching it off clears the date.
    if (clean.alwaysPresent === true && !clean.alwaysPresentFrom && !before.alwaysPresentFrom) {
      const tz = (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }))?.timezone ?? 'Asia/Kolkata';
      clean.alwaysPresentFrom = todayInOrgTz(tz);
    }
    if (clean.alwaysPresent === false) (clean as Record<string, unknown>).alwaysPresentFrom = null;
    await this.assertWorkLocationInOrg(clean.workLocationId, organizationId);
    // A work schedule from this organization only (null = follow the department).
    if (clean.workScheduleId) {
      const schedule = await this.scopedPrisma.workSchedule.findFirst({ where: { id: clean.workScheduleId, organizationId, isActive: true }, select: { id: true } });
      if (!schedule) throw new BadRequestException('That work schedule was not found.');
    }
    // The company brand may be changed, never to an inactive or foreign one; the employee ID is untouched either way.
    if (clean.brandId !== undefined && !(await sisterCompaniesOn(organizationId))) delete clean.brandId;
    if (clean.brandId && clean.brandId !== before.brandId) await this.assertBrandUsable(clean.brandId, organizationId);
    await this.assertOrgReferences(
      clean,
      organizationId,
      before.reportingManagerId,
    );
    if (typeof clean.contactNumber === 'string') {
      clean.contactNumber = formatIndianMobile(clean.contactNumber);
    }
    await this.assertContactNumberUnique(
      clean.contactNumber,
      organizationId,
      id,
    );

    // Same ROLES_HR_CAN_ASSIGN gate as create() — stripLockedFields() only
    // decides whether HR/Admin *may* touch `role` at all (vs. a plain
    // employee editing their own profile), it doesn't limit which role HR
    // can set it to. Without this check, HR could PATCH an employee's role
    // straight to ADMIN even though they're blocked from doing so at
    // creation time.
    if (clean.role !== undefined && clean.role !== Role.ADMIN && before.role === Role.ADMIN) {
      await assertAccountCanLeave(this.scopedPrisma, id, organizationId);
    }
    if (
      actor.role === Role.HR &&
      clean.role !== undefined &&
      !ROLES_HR_CAN_ASSIGN.includes(clean.role)
    ) {
      throw new ForbiddenException('Only an Admin can assign an Admin role.');
    }

    // Only ADMIN/HR ever reach `clean.isActive` at all — stripLockedFields
    // strips it for a plain employee editing their own profile — but
    // neither role check stops an Admin (or HR) from deactivating their
    // *own* record, which immediately revokes every one of their own
    // sessions below and locks them out with no one left to reactivate
    // them. Reactivating is still fine on your own record (e.g. an
    // in-progress self-edit that never actually went inactive).
    if (actor.id === id && clean.isActive === false) {
      throw new BadRequestException(
        'You cannot deactivate your own account — ask another Admin or HR to do it.',
      );
    }
    if (clean.isActive === false && before.isActive) {
      throw new BadRequestException(DEACTIVATION_BLOCKED_MESSAGE);
    }

    // The organization must always keep an active Admin: nobody can demote or deactivate the last one (this used to
    // be possible through PATCH even though the deactivate route refused it, leaving a company nobody could administer).
    if (
      before.role === Role.ADMIN &&
      ((clean.role !== undefined && clean.role !== Role.ADMIN) ||
        clean.isActive === false)
    ) {
      await this.assertAnotherActiveAdminRemains(id, organizationId);
    }

    // A person who has left (Released / Terminated / Absconded) can be brought back by Admin / HR changing their
    // status to a working one: that reinstates them - the account is reopened in the same save. Their status can also
    // be corrected between the exit statuses. Nothing else on a closed record changes (and flipping only isActive on
    // an exited person is refused: say which status they return to).
    const exitedBefore = EXIT_STATUSES.includes(before.employmentStatus);
    const targetStatus = clean.employmentStatus;
    const reinstating =
      exitedBefore &&
      targetStatus !== undefined &&
      targetStatus !== before.employmentStatus &&
      !LEAVING_STATUSES.includes(targetStatus);
    const correctingExit =
      exitedBefore &&
      targetStatus !== undefined &&
      targetStatus !== before.employmentStatus &&
      EXIT_STATUSES.includes(targetStatus);
    if (!before.isActive) {
      const touchedFields = Object.keys(clean).filter(
        (key) => clean[key as keyof UpdateEmployeeDto] !== undefined,
      );
      const statusOnly =
        touchedFields.length > 0 &&
        touchedFields.every(
          // employmentStatusKey is filled in by applyChosenStatus whenever the status changes.
          (k) => k === 'employmentStatus' || k === 'employmentStatusKey' || k === 'isActive',
        );
      const isReactivationOnly =
        touchedFields.length === 1 &&
        touchedFields[0] === 'isActive' &&
        clean.isActive === true;
      if (exitedBefore && isReactivationOnly) {
        throw new BadRequestException(
          `This employee has left (${before.employmentStatus}). Change their employment status to a working one (for example Confirmed) to reinstate them.`,
        );
      }
      if (
        !isReactivationOnly &&
        !((reinstating || correctingExit) && statusOnly)
      ) {
        throw new BadRequestException(
          'This employee is deactivated — reactivate them first before making any other changes.',
        );
      }
    }
    if (reinstating) {
      // Bringing someone back counts as adding an employee (checked against the company's cap).
      await assertEmployeeRoom(organizationId);
      // Reopening the account is part of the same save, so the status and the account never disagree.
      Object.assign(clean, { isActive: true });
    }

    // Admin and HR can change an employee's status to any other at any time. The only thing that is not a plain
    // edit is leaving: Resigned (serving notice) and the final exits, for someone who is still working, go through
    // Resignation / Offboarding - they need a last working day and the clearance and settlement behind them, and
    // closing the account first would leave the final pay impossible to calculate.
    const statusChanging =
      clean.employmentStatus !== undefined &&
      clean.employmentStatus !== before.employmentStatus;
    // An exit in progress (an open offboarding case) is ended in Offboarding, not by editing the status: moving them to a
    // working status here left the case, its last working day and the final settlement running behind a status that
    // said they were staying.
    if (
      statusChanging &&
      !LEAVING_STATUSES.includes(clean.employmentStatus as EmploymentStatus)
    ) {
      const openCase = await this.scopedPrisma.offboardingCase.findFirst({
        where: {
          organizationId,
          employeeId: id,
          status: { in: ['INITIATED', 'IN_PROGRESS'] },
        },
        select: { lastWorkingDay: true },
      });
      if (openCase) {
        throw new BadRequestException(
          `This employee's exit is in progress (last working day ${dmyText(openCase.lastWorkingDay.slice(0, 10))}). Cancel it in Offboarding to keep them - that also puts their status back.`,
        );
      }
    }
    // Onboarding is the status a new hire starts with; someone already on probation or confirmed does not go back to it
    // (it undid their confirmation and re-sent letters on the way forward again).
    if (
      statusChanging &&
      clean.employmentStatus === 'ONBOARDING' &&
      ['PROBATION', 'EXTENDED_PROBATION', 'CONFIRMED'].includes(
        before.employmentStatus,
      )
    ) {
      throw new BadRequestException(
        'An employee on probation or confirmed cannot be moved back to Onboarding.',
      );
    }
    // HR cannot move their own employment status (confirm their own probation, put themselves on hold or into
    // notice): another HR user or an Admin has to. An Admin is the top authority with no one above, so an Admin may -
    // same split as salary revision. The change is still in the status history and the audit log.
    if (statusChanging && actor.id === id && actor.role === Role.HR) {
      throw new ForbiddenException(
        'You cannot change your own employment status. An Admin or another HR user must do it.',
      );
    }
    const leaving =
      statusChanging &&
      LEAVING_STATUSES.includes(clean.employmentStatus as EmploymentStatus) &&
      !exitedBefore;
    if (leaving) {
      throw new BadRequestException(
        `Use Resignation or Offboarding to move an employee to ${clean.employmentStatus} - it records the last working day and runs the notice period, clearance and full & final settlement.`,
      );
    }
    // A closed account is not put into the notice stage (Resigned is for someone still working).
    if (
      exitedBefore &&
      statusChanging &&
      clean.employmentStatus === EmploymentStatus.RESIGNED
    ) {
      throw new BadRequestException(
        'Someone who has left cannot be set to Resigned (serving notice). Reinstate them to a working status first.',
      );
    }

    // probationStatus mirrors the employment status for the two probation outcomes, so the two never disagree.
    if (statusChanging && clean.employmentStatus === 'CONFIRMED') {
      Object.assign(clean, { probationStatus: 'CONFIRMED' });
    } else if (
      statusChanging &&
      clean.employmentStatus === 'EXTENDED_PROBATION'
    ) {
      Object.assign(clean, { probationStatus: 'EXTENDED' });
    } else if (statusChanging && clean.employmentStatus === 'PROBATION') {
      // Back on (or newly on) probation: the decision is pending again, so reminders and the tracker pick them up.
      Object.assign(clean, { probationStatus: 'PENDING' });
    }

    // The confirmation date follows the status: moving to Confirmed stamps today (unless one was given), moving back to a
    // probation / onboarding status clears it, and a given date has to belong to a Confirmed employee between joining and today.
    {
      const resultingStatus = (clean.employmentStatus ?? before.employmentStatus);
      const orgTz = (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }))?.timezone ?? 'Asia/Kolkata';
      const today = todayInOrgTz(orgTz);
      // Extending probation needs the new end date: a status change alone leaves the old, already-passed date and the
      // tracker keeps showing the person as overdue.
      if (statusChanging && resultingStatus === 'EXTENDED_PROBATION') {
        const newEnd = (clean as { probationEndDate?: unknown }).probationEndDate ?? before.probationEndDate;
        const endText = newEnd instanceof Date ? newEnd.toISOString().slice(0, 10) : typeof newEnd === 'string' ? newEnd.slice(0, 10) : '';
        if (!endText || endText < today) {
          throw new BadRequestException('Set the new probation end date (a date from today onwards) when you extend probation.');
        }
      }
      if (statusChanging && resultingStatus === 'CONFIRMED' && clean.confirmationDate === undefined) {
        Object.assign(clean, { confirmationDate: today });
      } else if (statusChanging && ['ONBOARDING', 'PROBATION', 'EXTENDED_PROBATION'].includes(resultingStatus) && clean.confirmationDate === undefined) {
        Object.assign(clean, { confirmationDate: null });
      }
      // Confirmation moves a probation-type employee to Permanent, so leave types and rules set for Permanent apply to them. An
      // explicitly chosen different type is respected.
      if (statusChanging && resultingStatus === 'CONFIRMED' && before.employeeType === 'probation' && (clean.employeeType === undefined || clean.employeeType === 'probation')) {
        Object.assign(clean, { employeeType: 'permanent' });
      }
      // Moving a Permanent employee onto probation puts them on the Probation type, so leave types set for probation apply.
      if (statusChanging && ['PROBATION', 'EXTENDED_PROBATION'].includes(resultingStatus) && before.employeeType === 'permanent' && (clean.employeeType === undefined || clean.employeeType === 'permanent')) {
        Object.assign(clean, { employeeType: 'probation' });
      }
      // Moving onto probation with no end date saved: work it out from the joining date and the company's probation length.
      if (statusChanging && resultingStatus === 'PROBATION' && clean.probationEndDate === undefined && !before.probationEndDate) {
        Object.assign(clean, { probationEndDate: addMonthsYmd(before.joiningDate.toISOString().slice(0, 10), await this.probationMonths(organizationId)) });
      }
      if (typeof clean.probationEndDate === 'string') {
        if (!['PROBATION', 'EXTENDED_PROBATION'].includes(resultingStatus)) {
          throw new BadRequestException('A probation end date can only be set for someone on probation.');
        }
        if (clean.probationEndDate <= before.joiningDate.toISOString().slice(0, 10)) {
          throw new BadRequestException('The probation end date must be after the joining date.');
        }
      }
      if (typeof clean.confirmationDate === 'string') {
        if (resultingStatus !== 'CONFIRMED') {
          throw new BadRequestException('A confirmation date can only be set for a Confirmed employee.');
        }
        const joined = before.joiningDate.toISOString().slice(0, 10);
        if (clean.confirmationDate < joined || clean.confirmationDate > today) {
          throw new BadRequestException('The confirmation date must be between the joining date and today.');
        }
      }
    }

    // An Admin reports to nobody: whenever the resulting role is Admin the reporting manager is cleared.
    if ((clean.role ?? before.role) === Role.ADMIN) {
      Object.assign(clean, { reportingManagerId: null, additionalReportingManagerIds: [] });
    } else if (clean.additionalReportingManagerIds !== undefined || clean.reportingManagerId) {
      // Extra managers: validated like the primary, never the person themself or the primary, no cycles. When only the
      // primary changes (an older client), a new primary that was already an extra manager is simply moved up.
      const primary = clean.reportingManagerId !== undefined ? clean.reportingManagerId : before.reportingManagerId;
      const wanted = clean.additionalReportingManagerIds ?? before.additionalReportingManagerIds ?? [];
      const extras = await this.cleanExtraManagers(wanted, primary, id, organizationId);
      for (const m of extras) await this.assertNoReportingCycle(id, m, organizationId);
      Object.assign(clean, { additionalReportingManagerIds: extras });
    }

    // Reporting manager: no self-reporting and no cycles in the chain.
    if (clean.reportingManagerId) {
      await this.assertNoReportingCycle(
        id,
        clean.reportingManagerId,
        organizationId,
      );
    }

    // Joining date: HR gets a one-time correction, an Admin can correct it as often as needed; never after payroll has
    // been processed for the employee.
    const joiningDateChange = await this.assertJoiningDateChangeAllowed(
      before,
      clean.joiningDate,
      organizationId,
      actor.role,
    );

    // Deactivating (not reactivating) someone who's still another active
    // employee's reportingManagerId requires reassigning those direct
    // reports first — otherwise they're left pointing at a manager who can
    // no longer even log in.
    if (clean.isActive === false && before.isActive) {
      // The registered account and the last active Admin must stay (Control Panel needs an active Admin per company).
      await assertAccountCanLeave(this.scopedPrisma, id, organizationId);
      await reassignDirectReportsBeforeDeactivation(
        {
          scopedPrisma: this.scopedPrisma,
          timelineService: this.timelineService,
          auditLogService: this.auditLogService,
        },
        id,
        reassignManagerId,
        organizationId,
        actor.id,
      );
    }

    // updateMany (not update) — its `where` accepts arbitrary filters, so
    // it can be organizationId-scoped directly, unlike update()'s unique-
    // only where (which the tenant-scope extension now forbids outright).
    // findByIdOrThrow above already confirmed the row exists in this org,
    // but re-scoping the write itself is what actually closes the gap,
    // not just the pre-check.
    const weeklyOffsData =
      clean.weeklyOffsOverride === undefined
        ? undefined
        : (() => {
            const v = normalizeWeeklyOffsOverride(clean.weeklyOffsOverride);
            return v === null ? Prisma.DbNull : (v as unknown as Prisma.InputJsonValue);
          })();
    const { weeklyOffsOverride: _weeklyOffsIn, ...cleanForDb } = clean;
    try {
      await this.scopedPrisma.user.updateMany({
        where: { id, organizationId },
        data: {
          ...cleanForDb,
          // The person's own weekly offs: checked and normalised; null / an empty list goes back to the department's.
          ...(clean.weeklyOffsOverride !== undefined
            ? { weeklyOffsOverride: weeklyOffsData }
            : {}),
          joiningDate: clean.joiningDate
            ? new Date(clean.joiningDate)
            : undefined,
          joiningDateChangedAt: joiningDateChange ? new Date() : undefined,
          // Bringing someone back (or reopening the account) ends the exit: its last working day must stop hiding them
          // from the trackers and cutting their payroll short.
          ...(clean.isActive === true && !before.isActive ? { exitDate: null } : {}),
        },
      });
    } catch (err) {
      // Same FK-target-doesn't-exist case as create() — a bogus
      // departmentId/reportingManagerId (or one from another org) should
      // be a clean 400, not a raw Prisma P2003 500.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2003'
      ) {
        throw new BadRequestException(
          'The specified department or reporting manager was not found.',
        );
      }
      throw err;
    }

    // Fields payroll reads (joining / exit date, employee type, location for state PT / LWF, department, schedule,
    // always-present, company brand, exclusion from payroll) changed: their open payroll runs must be recalculated.
    const PAYROLL_FIELDS = ['joiningDate', 'exitDate', 'employeeType', 'workLocationId', 'departmentId', 'workScheduleId', 'alwaysPresent', 'alwaysPresentFrom', 'brandId', 'excludeFromPayroll', 'gender', 'weeklyOffsOverride'];
    if (PAYROLL_FIELDS.some((k) => (clean as Record<string, unknown>)[k] !== undefined)) {
      await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId: id }).catch(() => 0);
    }

    // Their own work schedule changed: this month's days are judged again under it.
    if (clean.workScheduleId !== undefined && (clean.workScheduleId ?? null) !== ((before as unknown as { workScheduleId?: string | null }).workScheduleId ?? null)) {
      void this.attendanceService.rederiveCurrentMonth(organizationId, [], actor.id, [id]);
      await this.auditLogService.log({
        actorId: actor.id,
        action: 'EMPLOYEE_WORK_SCHEDULE_CHANGED',
        module: 'EMPLOYEE',
        organizationId,
        targetId: id,
        details: { from: (before as unknown as { workScheduleId?: string | null }).workScheduleId ?? null, to: clean.workScheduleId ?? null },
      });
    }

    // Their own weekly offs changed: this month's days are judged again under the new ones (a Wednesday that is now a working day, a
    // Sunday that is now a day off), and the change is recorded.
    if (clean.weeklyOffsOverride !== undefined) {
      const after = normalizeWeeklyOffsOverride(clean.weeklyOffsOverride);
      const prior = (before as unknown as { weeklyOffsOverride?: unknown }).weeklyOffsOverride ?? null;
      if (JSON.stringify(after) !== JSON.stringify(prior)) {
        void this.attendanceService.rederiveCurrentMonth(organizationId, [], actor.id, [id]);
        await this.auditLogService.log({
          actorId: actor.id,
          action: 'EMPLOYEE_WEEKLY_OFF_CHANGED',
          module: 'EMPLOYEE',
          organizationId,
          targetId: id,
          details: { from: prior, to: after },
        });
      }
    }

    if (joiningDateChange) {
      await this.syncAfterJoiningDateChange(
        before,
        joiningDateChange.newDate,
        actor,
        organizationId,
      );
    }

    // Losing login (exit status or plain deactivation) also kills every
    // live session — same revocation offboarding/password-reset use.
    if (clean.isActive === false && before.isActive) {
      await this.scopedPrisma.refreshToken.updateMany({
        where: { userId: id, organizationId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    // A new reporting line: the old manager's open request notices go, the new manager hears what is waiting.
    if (clean.reportingManagerId !== undefined || clean.additionalReportingManagerIds !== undefined) {
      await moveRequestNotices(
        this.scopedPrisma,
        { id: before.id, name: before.name },
        before,
        {
          reportingManagerId: clean.reportingManagerId !== undefined ? clean.reportingManagerId : before.reportingManagerId,
          additionalReportingManagerIds: clean.additionalReportingManagerIds ?? before.additionalReportingManagerIds,
        },
        organizationId,
      );
    }
    await this.logChangesIfAny(before, clean, actor.id, organizationId);
    await this.recordMovements(
      before,
      clean,
      { effectiveDate, changeReason, isPromotion },
      actor.id,
      organizationId,
    );

    // Tell the affected person their access role changed (security-relevant, and rare). Skipped
    // for a self-edit and for a deactivated account; best-effort, never fails the update.
    if (
      clean.role !== undefined &&
      clean.role !== before.role &&
      before.isActive &&
      before.id !== actor.id
    ) {
      void this.sendRoleChangedEmail(before, clean.role, organizationId);
    }

    // isActive isn't covered by logChangesIfAny (that only watches role/
    // designation/department/employmentStatus) — without this, toggling
    // it via this generic endpoint (as opposed to the dedicated
    // .../deactivate route) left an audit-log line but no Employee
    // Timeline entry at all, for either direction of the transition.
    if (clean.isActive !== undefined && clean.isActive !== before.isActive) {
      await this.timelineService.logEvent({
        organizationId,
        employeeId: id,
        eventKey: clean.isActive
          ? 'EMPLOYEE_REACTIVATED'
          : 'EMPLOYEE_DEACTIVATED',
        performedById: actor.id,
      });
    }

    const changedFieldKeys = Object.keys(clean).filter(
      (key) => clean[key as keyof UpdateEmployeeDto] !== undefined,
    );
    // Records before/after for every field that actually changed, not
    // just which field names were touched — a sensitive-change audit line
    // (role, isActive, department, designation, employment status) is far
    // less useful without knowing what it changed from and to.
    const changes: Record<string, { before: unknown; after: unknown }> = {};
    for (const key of changedFieldKeys) {
      const beforeVal = (before as Record<string, unknown>)[key];
      const afterVal = clean[key as keyof UpdateEmployeeDto];
      if (beforeVal !== afterVal)
        changes[key] = { before: beforeVal, after: afterVal };
    }

    await this.auditLogService.log({
      actorId: actor.id,
      action: reinstating ? 'EMPLOYEE_REINSTATED' : 'EMPLOYEE_UPDATED',
      module: 'EMPLOYEE',
      organizationId,
      targetId: id,
      details: { fields: changedFieldKeys, changes },
    });

    // Newly marked (or the start date moved): write the Present days since the effective date. Best-effort - the nightly sweep covers it too.
    if (clean.alwaysPresent === true && (!before.alwaysPresent || (clean.alwaysPresentFrom && clean.alwaysPresentFrom !== before.alwaysPresentFrom))) {
      try {
        await this.attendanceService.backfillAlwaysPresent(id, (clean.alwaysPresentFrom ?? before.alwaysPresentFrom) as string, organizationId);
      } catch (err) {
        this.logger.warn(`Always-present backfill for ${id} failed: ${(err as Error).message}`);
      }
    }

    // A change to what decides who a leave type applies to (department, category, gender, location, grade, status,
    // confirmation, joining date): this year's balances follow each leave type's own rules again.
    const eligibilityMoved = (['departmentId', 'employeeType', 'gender', 'workLocationId', 'gradeLevel', 'employmentStatus', 'confirmationDate', 'joiningDate'] as const).some((f) => {
      const next = (clean as Record<string, unknown>)[f];
      return next !== undefined && JSON.stringify(next) !== JSON.stringify((before as Record<string, unknown>)[f]);
    });
    if (eligibilityMoved) {
      try {
        await this.leaveBalanceService.recheckEmployeeEligibility(id, organizationId);
      } catch (err) {
        this.logger.warn(`Leave eligibility recheck for ${id} failed: ${(err as Error).message}`);
      }
    }

    if (trackingChange !== undefined && this.fieldTracking) {
      await this.fieldTracking.setEnabled(actor as never, [id], trackingChange);
    }
    // Moving a tracked person to another department or role switches tracking off (an office move should not leave a phone
    // reporting a location). HR can turn it back on in the same breath by setting the switch in this very edit, or later.
    if (
      before.fieldTrackingEnabled &&
      trackingChange === undefined &&
      before.isActive &&
      this.fieldTracking
    ) {
      const departmentMoved =
        clean.departmentId !== undefined &&
        clean.departmentId !== before.departmentId;
      const roleMoved = clean.role !== undefined && clean.role !== before.role;
      if (departmentMoved || roleMoved) {
        try {
          await this.fieldTracking.stopForChange(
            organizationId,
            id,
            departmentMoved ? 'department_changed' : 'role_changed',
            actor.id,
            { tellPerson: true },
          );
        } catch (err) {
          this.logger.warn(
            `Stopping live tracking for ${id} failed: ${(err as Error).message}`,
          );
        }
      }
    }

    // The probation outcome letter goes out with the decision (confirmation, or the extension notice), so HR does not have
    // to generate it. Only when the status actually changed to that outcome; quiet on failure (see sendLetterQuietly).
    if (statusChanging && before.isActive) {
      const letter =
        clean.employmentStatus === 'CONFIRMED'
          ? 'confirmationLetter'
          : clean.employmentStatus === 'EXTENDED_PROBATION'
            ? 'probationExtensionLetter'
            : null;
      if (letter) {
        await handleEventLetter(
          { letters: this.lettersService, logger: this.logger, prisma: this.scopedPrisma },
          { employeeId: id, key: letter, actorId: actor.id, organizationId },
        );
      }
    }

    return toSafe(await this.findByIdOrThrow(id, organizationId));
  }

  private async sendRoleChangedEmail(
    before: User,
    newRole: Role,
    organizationId: string,
  ): Promise<void> {
    try {
      const label = (r: Role) => r.charAt(0) + r.slice(1).toLowerCase();
      const variables = {
        employeeName: before.name,
        previousRole: label(before.role),
        newRole: label(newRole),
      };
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'ROLE_CHANGED',
        variables,
        this.emailTemplatesService.defaultFor('ROLE_CHANGED', variables),
      );
      await this.emailService.send({
        organizationId,
        to: before.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    } catch {
      // best-effort notice — the role change itself has already been saved
    }
  }

  // Append-only audit trail of role/designation/department/employmentStatus
  // transitions, written whenever update() actually changes one of them —
  // mirrors the original release's logAudit-adjacent behavior. Silent no-op for
  // any field the caller didn't touch.
  // Writes EmployeeMovement history rows (transfer / promotion / designation / manager change). The new values
  // were already applied to the user by update(); effectiveDate is recorded for history only — there is no
  // effective-dated future application. Also emits the PROMOTION / REPORTING_MANAGER_CHANGED timeline events.
  private async recordMovements(
    before: User,
    clean: UpdateEmployeeDto,
    meta: {
      effectiveDate?: string;
      changeReason?: string;
      isPromotion?: boolean;
    },
    changedById: string,
    organizationId: string,
  ) {
    const departmentChanged =
      clean.departmentId !== undefined &&
      clean.departmentId !== before.departmentId;
    const locationChanged =
      clean.workLocationId !== undefined &&
      clean.workLocationId !== before.workLocationId;
    const designationChanged =
      clean.designation !== undefined &&
      clean.designation !== before.designation;
    const gradeChanged =
      clean.gradeLevel !== undefined && clean.gradeLevel !== before.gradeLevel;
    const managerChanged =
      clean.reportingManagerId !== undefined &&
      clean.reportingManagerId !== before.reportingManagerId;
    if (
      !departmentChanged &&
      !locationChanged &&
      !designationChanged &&
      !gradeChanged &&
      !managerChanged
    )
      return;

    const base = {
      organizationId,
      employeeId: before.id,
      effectiveDate:
        meta.effectiveDate ?? (await orgToday(this.scopedPrisma, organizationId)),
      reason: meta.changeReason,
      changedById,
    };
    const rows: Prisma.EmployeeMovementUncheckedCreateInput[] = [];
    if (departmentChanged || locationChanged) {
      rows.push({
        ...base,
        type: 'TRANSFER',
        ...(departmentChanged && {
          previousDepartmentId: before.departmentId,
          newDepartmentId: clean.departmentId,
        }),
        ...(locationChanged && {
          previousWorkLocationId: before.workLocationId,
          newWorkLocationId: clean.workLocationId,
        }),
      });
    }
    if (designationChanged || gradeChanged) {
      rows.push({
        ...base,
        type: meta.isPromotion ? 'PROMOTION' : 'DESIGNATION_CHANGE',
        previousDesignation: designationChanged
          ? before.designation
          : undefined,
        newDesignation: designationChanged ? clean.designation : undefined,
        previousGradeLevel: gradeChanged ? before.gradeLevel : undefined,
        newGradeLevel: gradeChanged ? clean.gradeLevel : undefined,
      });
    }
    if (managerChanged) {
      rows.push({
        ...base,
        type: 'MANAGER_CHANGE',
        previousReportingManagerId: before.reportingManagerId,
        newReportingManagerId: clean.reportingManagerId,
      });
    }
    await this.scopedPrisma.employeeMovement.createMany({ data: rows });

    const eventLetterDeps = { letters: this.lettersService, logger: this.logger, prisma: this.scopedPrisma };
    if ((designationChanged || gradeChanged) && meta.isPromotion) {
      void handleEventLetter(eventLetterDeps, { employeeId: before.id, key: 'promotionLetter', actorId: changedById, organizationId });
    } else if (departmentChanged || locationChanged) {
      void handleEventLetter(eventLetterDeps, { employeeId: before.id, key: 'transferLetter', actorId: changedById, organizationId });
    }
    if ((designationChanged || gradeChanged) && meta.isPromotion) {
      await this.timelineService.logEvent({
        organizationId,
        employeeId: before.id,
        eventKey: 'PROMOTION',
        performedById: changedById,
        remarks: meta.changeReason,
      });
    }
    if (locationChanged) {
      await this.timelineService.logEvent({
        organizationId,
        employeeId: before.id,
        eventKey: 'WORK_LOCATION_CHANGED',
        performedById: changedById,
        remarks: meta.changeReason,
      });
    }
    if (managerChanged) {
      await this.timelineService.logEvent({
        organizationId,
        employeeId: before.id,
        eventKey: 'REPORTING_MANAGER_CHANGED',
        performedById: changedById,
        remarks: meta.changeReason,
      });
    }
  }

  private async logChangesIfAny(
    before: User,
    clean: UpdateEmployeeDto,
    changedById: string,
    organizationId: string,
  ) {
    const roleChanged = clean.role !== undefined && clean.role !== before.role;
    const designationChanged =
      clean.designation !== undefined &&
      clean.designation !== before.designation;
    const departmentChanged =
      clean.departmentId !== undefined &&
      clean.departmentId !== before.departmentId;

    if (roleChanged || designationChanged || departmentChanged) {
      await this.scopedPrisma.employeeRoleHistory.create({
        data: {
          organizationId,
          employeeId: before.id,
          previousRole: roleChanged ? before.role : undefined,
          newRole: roleChanged ? clean.role : undefined,
          previousDesignation: designationChanged
            ? before.designation
            : undefined,
          newDesignation: designationChanged ? clean.designation : undefined,
          previousDepartmentId: departmentChanged
            ? before.departmentId
            : undefined,
          newDepartmentId: departmentChanged ? clean.departmentId : undefined,
          changedById,
        },
      });
      if (roleChanged) {
        await this.timelineService.logEvent({
          organizationId,
          employeeId: before.id,
          eventKey: 'ROLE_CHANGED',
          performedById: changedById,
        });
      }
      if (designationChanged) {
        await this.timelineService.logEvent({
          organizationId,
          employeeId: before.id,
          eventKey: 'DESIGNATION_CHANGED',
          performedById: changedById,
        });
      }
      if (departmentChanged) {
        await this.timelineService.logEvent({
          organizationId,
          employeeId: before.id,
          eventKey: 'DEPARTMENT_CHANGED',
          performedById: changedById,
        });
      }
    }

    if (
      clean.employmentStatus !== undefined &&
      clean.employmentStatus !== before.employmentStatus
    ) {
      await this.scopedPrisma.employmentStatusHistory.create({
        data: {
          organizationId,
          employeeId: before.id,
          previousStatus: before.employmentStatus,
          newStatus: clean.employmentStatus,
          changedById,
          ...(clean.employeeType !== undefined && clean.employeeType !== before.employeeType
            ? { note: `Employee category changed from ${before.employeeType} to ${clean.employeeType}.` }
            : {}),
        },
      });
      // Generic fallback event for direct employmentStatus edits through
      // this endpoint. Flows with a dedicated meaning (probation
      // confirm/extend, offboarding) log their own specific eventKey
      // instead via their own services, so this only fires for the
      // plain PATCH /employees/:id path.
      const label = (v: string) => { const t = v.toLowerCase().replace(/_/g, ' '); return t.charAt(0).toUpperCase() + t.slice(1); };
      await this.timelineService.logEvent({
        organizationId,
        employeeId: before.id,
        eventKey: 'EMPLOYEE_UPDATED',
        performedById: changedById,
        description:
          `Employment status changed from ${label(before.employmentStatus)} to ${label(clean.employmentStatus)}.` +
          (clean.employeeType !== undefined && clean.employeeType !== before.employeeType ? ` Employee category changed to ${clean.employeeType}.` : ''),
      });
    }
  }

  private async assertAnotherActiveAdminRemains(
    id: string,
    organizationId: string,
  ) {
    const others = await this.scopedPrisma.user.count({
      where: {
        organizationId,
        role: Role.ADMIN,
        isActive: true,
        id: { not: id },
      },
    });
    if (others === 0) {
      throw new BadRequestException(
        'This is the only active Admin. Make another employee an Admin first, then change or deactivate this one.',
      );
    }
  }

  // Kept so the route answers clearly: an employee is never deactivated directly any more (see
  // DEACTIVATION_BLOCKED_MESSAGE). Closing the account is the last step of Offboarding, which settles the final pay
  // first and records the exit.
   
  /** Reassign all of a manager's active reports (primary or additional) to a replacement manager at once. */
  async reassignAllReports(
    managerId: string,
    newManagerId: string,
    actor: Actor & { id: string },
    organizationId: string,
  ) {
    const manager = await this.scopedPrisma.user.findFirst({ where: { id: managerId, organizationId }, select: { id: true } });
    if (!manager) throw new NotFoundException('Employee not found.');
    return reassignReports(
      { scopedPrisma: this.scopedPrisma, timelineService: this.timelineService, auditLogService: this.auditLogService },
      managerId,
      newManagerId,
      organizationId,
      actor.id,
    );
  }

  async deactivate(
    id: string,
    dto: DeactivateEmployeeDto,
    actor: Actor & { id: string },
    organizationId: string,
  ): Promise<never> {
    void dto;
    void organizationId;
    if (actor.id === id) {
      throw new BadRequestException(
        'You cannot deactivate your own account — ask another Admin or HR to do it.',
      );
    }
    throw new BadRequestException(DEACTIVATION_BLOCKED_MESSAGE);
  }

  private async findByIdOrThrow(
    id: string,
    organizationId: string,
  ): Promise<User> {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id, organizationId },
      include: { workLocation: WORK_LOCATION_SELECT },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
    return employee;
  }

  // Returns the change descriptor when joiningDate really changes (null when it is absent/unchanged).
  // Allowed once per employee for HR, any number of times for an Admin, and only while no payroll for them is past the
  // editable draft/calculated stage - a verified/approved/locked/paid run is final, so the date is frozen for everyone.
  private async assertJoiningDateChangeAllowed(
    before: {
      id: string;
      joiningDate: Date;
      joiningDateChangedAt: Date | null;
    },
    newDateStr: string | undefined,
    organizationId: string,
    actorRole: Role,
  ): Promise<{ newDate: string } | null> {
    if (!newDateStr) return null;
    const newDate = newDateStr.slice(0, 10);
    if (newDate === before.joiningDate.toISOString().slice(0, 10)) return null;
    if (before.joiningDateChangedAt && actorRole !== Role.ADMIN) {
      throw new BadRequestException(
        'The joining date has already been changed once. Only an Admin can change it again.',
      );
    }
    const processed = await this.scopedPrisma.payrollRun.findFirst({
      where: {
        organizationId,
        employeeId: before.id,
        status: {
          in: [
            PayrollRunStatus.VERIFIED,
            PayrollRunStatus.APPROVED,
            PayrollRunStatus.LOCKED,
            PayrollRunStatus.PAID,
          ],
        },
      },
      select: { id: true },
    });
    if (processed) {
      throw new BadRequestException(
        'The joining date cannot be changed after payroll has been processed for this employee.',
      );
    }
    return { newDate };
  }

  // Attendance and payroll are derived from the joining date: days before it have no attendance row, days from it
  // do. Re-aligns the rows (drops empty system rows before the new date, creates the ones the earlier date now
  // needs) and recalculates the employee's still-open payroll runs so payslips follow the new date.
  private async syncAfterJoiningDateChange(
    before: { id: string; joiningDate: Date },
    newDate: string,
    actor: Actor & { id: string; role: Role },
    organizationId: string,
  ) {
    const oldDate = before.joiningDate.toISOString().slice(0, 10);
    const orgRow = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const yesterday = addDaysStr(
      todayInOrgTz(orgRow?.timezone ?? 'Asia/Kolkata'),
      -1,
    );

    if (newDate > oldDate) {
      // Moved later: system-generated empty rows before the new date no longer belong.
      await this.scopedPrisma.attendance.deleteMany({
        where: {
          organizationId,
          employeeId: before.id,
          date: { lt: newDate },
          inTime: null,
          status: {
            in: [
              AttendanceStatus.ABSENT,
              AttendanceStatus.WEEKLY_OFF,
              AttendanceStatus.HOLIDAY,
            ],
          },
        },
      });
    } else {
      // Moved earlier: create the rows for newDate..(oldDate - 1) that the nightly sweep never wrote.
      const last =
        addDaysStr(oldDate, -1) < yesterday
          ? addDaysStr(oldDate, -1)
          : yesterday;
      const dates = enumerateDateStrings(newDate, last).slice(0, 366);
      // One query for the days that already have a row, then the missing ones a few at a time. This used to look each
      // day up on its own, write it one after another and - the real cost - send the employee a "marked absent"
      // notification and e-mail for every one of those past days, so a joining date moved back by months kept the
      // request busy for minutes (and the screen on its loader) and filled the employee's inbox. The rows are written
      // quietly now: these are not absences anyone needs to be told about.
      const have = new Set(
        (
          await this.scopedPrisma.attendance.findMany({
            where: {
              organizationId,
              employeeId: before.id,
              date: { gte: newDate, lte: last },
            },
            select: { date: true },
          })
        ).map((r) => r.date),
      );
      await mapWithConcurrency(
        dates.filter((d) => !have.has(d)),
        4,
        (date) =>
          this.attendanceService.recalculateAttendanceForDay(
            this.scopedPrisma,
            before.id,
            date,
            organizationId,
            { quiet: true },
          ),
      );
    }

    // The salary structure starts when the person joins: a component whose first row begins on the old joining date now
    // begins on the new one. Without this a revision effective from the new date was refused ("cannot start before the
    // current one"), because the structure still began on the date that had just been corrected. Only rows that start
    // exactly on the old date and are still in force on the new one are moved, so a later revision is never disturbed;
    // the date change is refused once any payroll is verified, so no signed-off month can be affected.
    await this.alignSalaryStructureStart(
      before.id,
      oldDate,
      newDate,
      actor.id,
      organizationId,
    );

    // This year's leave was credited for the old joining date: someone created with a wrong date (e.g. 01-01-2000) got
    // the whole annual quota, and moving the date to this year has to cut it to the prorated share (and the other way
    // round). Unlike a leave-type edit, this sets the credit to exactly what the new date earns, even when leave already
    // taken or booked exceeds it (the balance then shows the shortfall) - keeping the higher figure left days the new
    // joining date had not earned.
    const leaveTypes = await this.scopedPrisma.leaveType.findMany({
      where: { organizationId, isActive: true },
    });
    await this.scopedPrisma.$transaction(async (tx) => {
      for (const leaveType of leaveTypes) {
        await this.leaveBalanceService.reconcileUpfrontCredit(
          tx,
          leaveType,
          organizationId,
          { employeeIds: [before.id], exact: true },
        );
      }
    });

    // Recalculate only the months that have an open (draft/calculated) payroll run in the affected range.
    const from = (newDate < oldDate ? newDate : oldDate).slice(0, 7);
    const to = (newDate < oldDate ? oldDate : newDate).slice(0, 7);
    const runs = await this.scopedPrisma.payrollRun.findMany({
      where: {
        organizationId,
        employeeId: before.id,
        isFinalSettlement: false,
        runSequence: 0,
        status: { in: [PayrollRunStatus.DRAFT, PayrollRunStatus.CALCULATED] },
      },
      select: { month: true, year: true },
    });
    for (const run of runs) {
      const key = `${run.year}-${String(run.month).padStart(2, '0')}`;
      if (key < from || key > to) continue;
      await this.payrollService.calculate(
        { employeeId: before.id, month: run.month, year: run.year },
        // calculate() only reads actor.id / actor.role, both present here.
        actor as unknown as Parameters<PayrollService['calculate']>[1],
        organizationId,
      );
    }
  }

  private async alignSalaryStructureStart(
    employeeId: string,
    oldDate: string,
    newDate: string,
    actorId: string,
    organizationId: string,
  ) {
    const rows = await this.scopedPrisma.employeeSalaryComponent.findMany({
      where: {
        organizationId,
        employeeId,
        effectiveFrom: oldDate,
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: newDate } }],
      },
      select: { id: true, componentCode: true },
    });
    if (rows.length === 0) return;
    await this.scopedPrisma.employeeSalaryComponent.updateMany({
      where: { organizationId, id: { in: rows.map((r) => r.id) } },
      data: { effectiveFrom: newDate },
    });
    await this.auditLogService.log({
      actorId,
      action: 'EMPLOYEE_SALARY_START_ALIGNED',
      module: 'PAYROLL',
      organizationId,
      targetId: employeeId,
      details: {
        reason: 'Joining date corrected',
        from: oldDate,
        to: newDate,
        components: rows.map((r) => r.componentCode),
      },
    });
  }

  // Rejects a reporting manager that is the employee themself, or whose own
  // manager chain already leads back to the employee (which would close a
  // cycle). Bounded walk so pre-existing corrupt chains can't loop forever.
  private async assertNoReportingCycle(
    employeeId: string,
    managerId: string,
    organizationId: string,
  ) {
    if (managerId === employeeId) {
      throw new BadRequestException(
        'An employee cannot be their own reporting manager.',
      );
    }
    const seen = new Set<string>();
    let current: string | null = managerId;
    for (let hops = 0; current && hops < MAX_MANAGER_CHAIN_HOPS; hops++) {
      if (current === employeeId) {
        throw new BadRequestException(
          'This reporting manager would create a circular reporting chain.',
        );
      }
      if (seen.has(current)) break; // existing cycle not involving this employee
      seen.add(current);
      const row: { reportingManagerId: string | null } | null =
        await this.scopedPrisma.user.findFirst({
          where: { id: current, organizationId },
          select: { reportingManagerId: true },
        });
      current = row?.reportingManagerId ?? null;
    }
  }

  // The additional reporting managers to store: each must be an active Admin, HR or Manager of this organisation; the
  // employee themself, the primary manager and duplicates are dropped.
  private async cleanExtraManagers(
    ids: string[] | undefined,
    primaryId: string | null | undefined,
    selfId: string | undefined,
    organizationId: string,
  ): Promise<string[]> {
    const wanted = [...new Set((ids ?? []).filter((x) => !!x && x !== selfId && x !== primaryId))];
    if (wanted.length === 0) return [];
    const found = await this.scopedPrisma.user.findMany({
      where: { id: { in: wanted }, organizationId, isActive: true },
      select: { id: true, role: true },
    });
    if (found.length !== wanted.length) {
      throw new BadRequestException('One of the additional reporting managers was not found.');
    }
    if (found.some((m) => m.role === Role.EMPLOYEE)) {
      throw new BadRequestException('Every reporting manager must be an Admin, HR or Manager.');
    }
    return wanted;
  }

  // departmentId / reportingManagerId must reference a row of the caller's
  // own organization. The FKs are on id alone, so without this a
  // Department/User id from another tenant was accepted and full-profile
  // then showed that org's department/manager names. Same 400 whether the
  // id doesn't exist at all or exists in another org — no existence oracle.
  private async assertOrgReferences(
    refs: {
      departmentId?: string | null;
      reportingManagerId?: string | null;
    },
    organizationId: string,
    // The manager already on the record — an unchanged legacy assignment (e.g.
    // a plain EMPLOYEE set before the role rule existed) must not block
    // unrelated edits, so the role check applies only to a new choice.
    currentManagerId?: string | null,
  ) {
    if (refs.departmentId) {
      const dept = await this.scopedPrisma.department.findFirst({
        where: { id: refs.departmentId, organizationId },
        select: { id: true },
      });
      if (!dept) {
        throw new BadRequestException(
          'The specified department was not found.',
        );
      }
    }
    if (refs.reportingManagerId) {
      const manager = await this.scopedPrisma.user.findFirst({
        where: { id: refs.reportingManagerId, organizationId },
        select: { id: true, role: true },
      });
      if (!manager) {
        throw new BadRequestException(
          'The specified reporting manager was not found.',
        );
      }
      // Only manager-level roles can approve/manage others, so a plain
      // EMPLOYEE is never a valid reporting manager.
      if (
        manager.role === Role.EMPLOYEE &&
        refs.reportingManagerId !== currentManagerId
      ) {
        throw new BadRequestException(
          'The reporting manager must be an Admin, HR or Manager.',
        );
      }
    }
  }

  // contactNumber is stored in two different shapes depending on who last
  // saved it — plain 10-digit from the admin Add/Edit Employee form, or
  // "+91 xxxxxxxxxx" from self-service My Profile's PhoneInput (see
  // EmployeeFullProfile.tsx's PHONE_KEYS comment for the same split) — so
  // an exact-string duplicate check would miss "+91 9876543210" matching
  // an existing plain "9876543210". Compare by the trailing 10 digits
  // instead, which is what actually identifies an Indian mobile number
  // regardless of which form last wrote it.
  private normalizeContactNumber(value: string): string {
    return value.replace(/\D/g, '').slice(-10);
  }

  // One contact number belongs to one person — same reasoning as the PAN/
  // UAN uniqueness check in employee-profile.service.ts, but contactNumber
  // lives as a plain column on User (not inside the encrypted personalData
  // blob), so this can query it directly instead of decrypting every row.
  // Scoped to this organization only, matching that same PAN/UAN
  // precedent — two different orgs' employees aren't the same tenant's
  // data and were never checked against each other for any other
  // identifier either.
  private async assertContactNumberUnique(
    contactNumber: string | undefined,
    organizationId: string,
    excludeId?: string,
  ): Promise<void> {
    if (!contactNumber) return;
    const normalized = this.normalizeContactNumber(contactNumber);
    if (normalized.length !== 10) return;
    const others = await this.scopedPrisma.user.findMany({
      where: {
        organizationId,
        contactNumber: { not: '' },
        ...(excludeId && { id: { not: excludeId } }),
      },
      select: { contactNumber: true },
    });
    const clash = others.some(
      (u) => this.normalizeContactNumber(u.contactNumber) === normalized,
    );
    if (clash) {
      throw new ConflictException(
        'This contact number is already in use by another employee.',
      );
    }
  }

  // workLocationId (nullable override) must reference a location of the same organization.
  // Gives several employees the same company (or none) in one go. Only the tag changes: employee IDs and past payslips never do.
  // HR cannot change an Admin's record (the same rule as editing one), so those rows are skipped and counted.
  async bulkSetCompany(
    employeeIds: string[],
    brandId: string | null,
    actor: Actor & { id: string; role: Role },
    organizationId: string,
  ) {
    if (!(await sisterCompaniesOn(organizationId))) {
      throw new ForbiddenException('Sister companies is not switched on for your company.');
    }
    if (brandId) await this.assertBrandUsable(brandId, organizationId);
    const targets = await this.scopedPrisma.user.findMany({
      where: { id: { in: employeeIds }, organizationId },
      select: { id: true, role: true },
    });
    const allowed = targets.filter((t) => actor.role === Role.ADMIN || t.role !== Role.ADMIN);
    if (allowed.length > 0) {
      await this.scopedPrisma.user.updateMany({ where: { id: { in: allowed.map((t) => t.id) }, organizationId }, data: { brandId } });
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'EMPLOYEES_COMPANY_SET',
      module: 'EMPLOYEE',
      organizationId,
      targetId: brandId ?? 'none',
      details: { brandId, employeeIds: allowed.map((t) => t.id) },
    });
    return { updated: allowed.length, skipped: employeeIds.length - allowed.length };
  }

  async bulkUpdate(
    dto: BulkUpdateEmployeesDto,
    actor: Actor & { id: string; role: Role },
    organizationId: string,
  ) {
    const { employeeIds, ...changes } = dto;
    const patch = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined && v !== '')) as Partial<UpdateEmployeeDto>;
    if (Object.keys(patch).length === 0) throw new BadRequestException('Choose at least one thing to change.');
    if ((patch as { workScheduleId?: string | null }).workScheduleId === 'DEPARTMENT') (patch as { workScheduleId?: string | null }).workScheduleId = null;
    if (patch.reportingManagerId && employeeIds.includes(patch.reportingManagerId)) {
      throw new BadRequestException('A person cannot be moved under themselves. Remove them from the selection or pick another manager.');
    }
    const updated: string[] = [];
    const failed: { employeeId: string; name: string; error: string }[] = [];
    for (const id of employeeIds) {
      try {
        // Someone serving notice or who has left is never moved by accident from a bulk change (it would quietly cancel a
        // resignation or reinstate them): that is done one person at a time, through Resignation / Offboarding or their own Edit screen.
        if (patch.employmentStatus || patch.employmentStatusKey) {
          const current = await this.scopedPrisma.user.findFirst({ where: { id, organizationId }, select: { employmentStatus: true } });
          if (current && LEAVING_STATUSES.includes(current.employmentStatus)) {
            throw new BadRequestException(`Is leaving or has left (${current.employmentStatus}). Change this from Resignation / Offboarding or their own Edit screen.`);
          }
        }
        await this.update(id, patch, actor, organizationId);
        updated.push(id);
      } catch (err) {
        const target = await this.scopedPrisma.user.findFirst({ where: { id, organizationId }, select: { name: true } });
        failed.push({ employeeId: id, name: target?.name ?? 'Unknown', error: err instanceof Error ? err.message : 'Could not be updated.' });
      }
    }
    return { updated: updated.length, failed };
  }

  // Marks several employees always-present (or normal) in one go. HR cannot change an Admin's record, so those are skipped and counted.
  async bulkSetAlwaysPresent(
    employeeIds: string[],
    alwaysPresent: boolean,
    from: string | undefined,
    actor: Actor & { id: string; role: Role },
    organizationId: string,
  ) {
    const tz = (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }))?.timezone ?? 'Asia/Kolkata';
    const start = from ?? todayInOrgTz(tz);
    const targets = await this.scopedPrisma.user.findMany({ where: { id: { in: employeeIds }, organizationId }, select: { id: true, role: true } });
    const allowed = targets.filter((t) => actor.role === Role.ADMIN || t.role !== Role.ADMIN);
    if (allowed.length > 0) {
      await this.scopedPrisma.user.updateMany({
        where: { id: { in: allowed.map((t) => t.id) }, organizationId },
        data: { alwaysPresent, alwaysPresentFrom: alwaysPresent ? start : null },
      });
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'EMPLOYEES_ALWAYS_PRESENT_SET',
      module: 'EMPLOYEE',
      organizationId,
      targetId: 'bulk',
      details: { alwaysPresent, from: alwaysPresent ? start : null, employeeIds: allowed.map((t) => t.id) },
    });
    if (alwaysPresent) {
      for (const t of allowed) {
        try {
          await this.attendanceService.backfillAlwaysPresent(t.id, start, organizationId);
        } catch (err) {
          this.logger.warn(`Always-present backfill for ${t.id} failed: ${(err as Error).message}`);
        }
      }
    }
    return { updated: allowed.length, skipped: employeeIds.length - allowed.length };
  }

  // Sets overtime eligibility for several employees at once (override of the rule sets); FOLLOW_POLICY clears it.
  async bulkSetOvertimeEligibility(
    employeeIds: string[],
    eligibility: 'ELIGIBLE' | 'NOT_ELIGIBLE' | 'FOLLOW_POLICY',
    actor: Actor & { id: string; role: Role },
    organizationId: string,
  ) {
    const targets = await this.scopedPrisma.user.findMany({ where: { id: { in: employeeIds }, organizationId }, select: { id: true, role: true } });
    const allowed = targets.filter((t) => actor.role === Role.ADMIN || t.role !== Role.ADMIN);
    if (allowed.length > 0) {
      await this.scopedPrisma.user.updateMany({
        where: { id: { in: allowed.map((t) => t.id) }, organizationId },
        data: { overtimeEligibility: eligibility === 'FOLLOW_POLICY' ? null : eligibility },
      });
    }
    await this.auditLogService.log({
      actorId: actor.id,
      action: 'EMPLOYEES_OVERTIME_ELIGIBILITY_SET',
      module: 'EMPLOYEE',
      organizationId,
      targetId: 'bulk',
      details: { eligibility, employeeIds: allowed.map((t) => t.id) },
    });
    return { updated: allowed.length, skipped: employeeIds.length - allowed.length };
  }

  // A new employee gets the brand picked, else the default brand (if there is one), else none. null means none, even with a default.
  private async brandForNewEmployee(brandId: string | null | undefined, organizationId: string): Promise<string | null> {
    // Sister companies switched off: no new employee is tagged, and the company's own ID series is used.
    if (!(await sisterCompaniesOn(organizationId))) return null;
    if (brandId === null) return null;
    if (brandId) {
      await this.assertBrandUsable(brandId, organizationId);
      return brandId;
    }
    const fallback = await this.scopedPrisma.companyBrand.findFirst({ where: { organizationId, isDefault: true, isActive: true }, select: { id: true } });
    return fallback?.id ?? null;
  }

  private async assertBrandUsable(brandId: string, organizationId: string) {
    const brand = await this.scopedPrisma.companyBrand.findFirst({ where: { id: brandId, organizationId }, select: { isActive: true } });
    if (!brand) throw new BadRequestException('The specified company was not found.');
    if (!brand.isActive) throw new BadRequestException('That company is inactive. Pick an active one.');
  }

  private async assertWorkLocationInOrg(
    workLocationId: string | null | undefined,
    organizationId: string,
  ) {
    if (!workLocationId) return;
    const loc = await this.scopedPrisma.workLocation.findFirst({
      where: { id: workLocationId, organizationId },
      select: { id: true },
    });
    if (!loc) {
      throw new BadRequestException(
        'The specified work location was not found.',
      );
    }
  }
}

// Bulk-import rows are untyped, client-parsed spreadsheet cells — this
// coerces only actual strings/numbers/booleans (the values a spreadsheet
// cell can realistically hold) rather than blindly calling String() on an
// arbitrary unknown, which could stringify to "[object Object]". Same
// helper as HolidaysService/AttendanceService use for the same reason.
function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

// profileImage is stored as a durable relativeKey (never a signed URL —
// see file-token.ts), so every response that surfaces one signs it fresh,
// same pattern as PolicyDocument's withSignedUrl / OrganizationSettings'
// withSignedUrls.
// Effective work location = user.workLocationId ?? department.workLocationId (see common/effective-work-location.ts).
const WORK_LOCATION_SELECT = {
  select: { id: true, name: true, state: true },
} as const;

// A MANAGER sees other employees' sensitive identifiers (PAN/Aadhaar/UAN/bank/passport) masked to the last 4
// characters; HR/ADMIN and the employee themself see everything.
function maskFor(actor: Actor, targetId: string): boolean {
  // EMPLOYEE now reaches findAll too (Reporting Structure's org-chart view
  // is open to everyone) — mask personalData for anyone below HR/Admin
  // looking at someone else's row, not just MANAGER, or an employee
  // browsing that list would see every colleague's bank/PAN/Aadhar/address.
  return (
    actor.role !== Role.ADMIN && actor.role !== Role.HR && actor.id !== targetId
  );
}

// Shared by both the initial welcome email (create()) and
// resendCredentials() — same content either way, just a different
// recipient address and (for a resend) a freshly-generated password.
function welcomeEmailHtml(params: {
  companyName: string;
  name: string;
  employeeId: string;
  email: string;
  setPasswordUrl: string;
}): string {
  const loginUrl = `${frontendUrl()}/login`;
  const name = escapeHtml(params.name);
  const company = escapeHtml(params.companyName);
  return `
    <p>Hello ${name},</p>
    <p>Your account on ${company} HRMS is ready. Set your password with the link below, then sign in with your login email and that password:</p>
    <p>
      Login email: <strong>${escapeHtml(params.email)}</strong><br>
      Login URL: <a href="${loginUrl}">${loginUrl}</a><br>
      Employee ID (reference only): <strong>${escapeHtml(params.employeeId)}</strong>
    </p>
    <p><a href="${params.setPasswordUrl}">Set your password</a> (this link works once and expires in 7 days).</p>
  `;
}
