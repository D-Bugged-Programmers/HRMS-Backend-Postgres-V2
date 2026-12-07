// Purpose: Handles registration (org + founder bootstrap), login, token refresh/rotation, logout, and
// password reset/change.
// Responsibilities: Owns JWT access/refresh token issuance and hashing; delegates default-data seeding on
// registration to StatutoryConfigService, LeaveTypesService, SalaryComponentsService and
// EmailTemplatesService, and employeeId generation to EmployeeIdService, all inside one transaction.
// Holiday Calendar is deliberately NOT seeded here — see the comment at the seeding call site below.
// Important: register() and resetPassword() must run on the tenant-scope-extended client's own
// $transaction (see constructor comment) or the tx writes silently bypass tenant scoping. Refresh tokens
// rotate on every use (revoke-and-reissue) to limit replay of a leaked token. forgotPassword() and
// findRefreshTokenByHash() deliberately return the same response/bypass tenant scoping for tenant-unknown
// lookups by design, not by oversight.
import { statutorySwitchesToday } from '../statutory-config/statutory-switches';
import { statusLabel } from '../organizations/employment-status-config';
import { ClientType, SIGNED_IN_ELSEWHERE_MESSAGE } from './client-type';
import { isPlaceholderEmail, loginRefusal, readLoginPolicy } from '../common/no-email';
import { EXIT_ACCESS_ENDED_MESSAGE, exitAccessEnded } from '../common/exit-access';
import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  Inject,
  Injectable,
  Optional,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ResendVerificationDto, VerifyEmailDto } from './dto/verify-email.dto';
import { escapeHtml } from '../email-templates/email-layout';
import {
  confirmEmailHtml,
  founderWelcomeHtml,
} from '../email-templates/founder-emails';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { EmploymentStatus, Role, User } from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { signFileToken, SESSION_ASSET_TTL_SECONDS } from '../files/file-token';
import { maskRevealable } from '../employees/personal-data-mask';
import {
  signPersonalDataFileUrls,
  uanRequiredFor,
  pranRequiredFor,
  aadhaarRequiredFor,
} from '../employees/personal-data';
import { UsersService } from '../users/users.service';
import { MaintenanceService } from '../maintenance/maintenance.service';
import { sisterCompaniesOn } from '../module-access/module-gate';
import { companyInitials, uniqueEmployeeIdPrefix } from '../common/employee-id-prefix';
import { takenEmployeeIdPrefixes } from '../common/employee-id-prefixes';
import { EmployeeIdService } from '../employees/employee-id.service';
import { StatutoryConfigService } from '../statutory-config/statutory-config.service';
import { LeaveTypesService } from '../leave-types/leave-types.service';
import { OrgListItemsService } from '../org-list-items/org-list-items.service';
import { DocumentsService } from '../documents/documents.service';
import { TaxSlabsService } from '../tax-slabs/tax-slabs.service';
import { SalaryComponentsService } from '../salary-components/salary-components.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { LetterTemplatesService } from '../letter-templates/letter-templates.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmailService } from '../notifications/email.service';
import { ControlCenterClient } from '../platform-internal/control-center.client';
import { frontendUrl } from '../common/frontend-url';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { readSessionPolicy } from './session-policy';
import { AuthUserDto } from './dto/auth-response.dto';
import { JwtPayload } from '../common/interfaces/jwt-payload.interface';
import {
  REFRESH_TOKEN_TTL_DAYS,
  ACCESS_TOKEN_TTL_SECONDS,
  LOGIN_MAX_FAILED_ATTEMPTS,
  LOGIN_LOCKOUT_MINUTES,
  SESSION_EXPIRED_MESSAGE,
} from './auth.constants';
import { isSelfieRequired } from '../common/selfie-requirement';
import { locationModeForPunch, resolveLocationMode } from '../common/location-requirement';
import { resolveAttendanceMethod } from '../common/attendance-method';

const SALT_ROUNDS = Number(process.env.BCRYPT_SALT_ROUNDS ?? 10);
// 15 minutes. Keep the "expires in 15 minutes" wording in the password reset email (email-template-defaults.ts) in step.
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
const EMAIL_VERIFICATION_TTL_MS = 48 * 60 * 60 * 1000;
// On unless REQUIRE_EMAIL_VERIFICATION=false (the e2e environment, which registers and signs in within one run).
const emailVerificationRequired = () =>
  process.env.REQUIRE_EMAIL_VERIFICATION !== 'false';
// See refresh(): a rotated refresh token replayed within this window is a
// concurrent-tab race, not reuse, and doesn't trigger family revocation.
export const REFRESH_REUSE_GRACE_MS = 5_000;
// Same generic message regardless of whether the email exists — never
// reveals account existence, ported from the original release's forgotPassword.
// Shown when a new password equals the one it replaces (change password and reset password alike).
const SAME_PASSWORD_MESSAGE =
  'The new password cannot be the same as the previous password.';

const FORGOT_PASSWORD_GENERIC_MESSAGE =
  'If that email exists, a reset link has been sent.';
// Final exit statuses — never allowed to log in or refresh, independent of isActive. RESIGNED is not here: it is the
// notice stage, and someone serving notice still works and signs in.
const LOGIN_BLOCKED_STATUSES: EmploymentStatus[] = [
  EmploymentStatus.RELEASED,
  EmploymentStatus.TERMINATED,
  EmploymentStatus.ABSCONDED,
];

// A bcrypt hash of a random value, made once on first use: compared against when there is no real hash to check, so
// the unknown-account path costs what the wrong-password path costs.
let decoyHash: Promise<string> | null = null;
function decoyPasswordHash(): Promise<string> {
  decoyHash ??= bcrypt.hash(
    crypto.randomBytes(16).toString('hex'),
    SALT_ROUNDS,
  );
  return decoyHash;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

// "rohit.mane@acme.com" -> "r***e@acme.com": enough to recognise the address, not enough to reveal it.
function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return email;
  const head = local.slice(0, 1);
  const tail = local.length > 2 ? local.slice(-1) : '';
  return `${head}***${tail}@${domain}`;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    // The tenant-scope-extended client only, including for
    // $transaction() — see the identical comment on EmployeesService for
    // why the plain (unextended) client's $transaction must not be used
    // for a transaction that writes a tenant-scoped model.
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly usersService: UsersService,
    private readonly employeeIdService: EmployeeIdService,
    private readonly statutoryConfigService: StatutoryConfigService,
    private readonly leaveTypesService: LeaveTypesService,
    private readonly orgListItemsService: OrgListItemsService,
    private readonly documentsService: DocumentsService,
    private readonly taxSlabsService: TaxSlabsService,
    private readonly salaryComponentsService: SalaryComponentsService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly letterTemplatesService: LetterTemplatesService,
    private readonly auditLogService: AuditLogService,
    private readonly emailService: EmailService,
    private readonly controlCenter: ControlCenterClient,
    private readonly jwt: JwtService,
    // Optional so the many tests that build AuthService by hand need not supply it; in the app it is always injected.
    @Optional() private readonly maintenance?: MaintenanceService,
  ) {}

  /**
   * Self-registration. The company is created PENDING (and inactive): nobody in it can sign in until a Super Admin approves it in
   * the Control Center. `preApproved` is for the Control Center's own "create customer", where a Super Admin is the one creating it.
   */
  async register(dto: RegisterDto, options: { preApproved?: boolean } = {}) {
    const preApproved = options.preApproved === true;
    // A founder cannot sign in until they confirm by email, so refuse up front - before an organisation exists -
    // when this server could not deliver that email, instead of creating an account nobody can open.
    if (emailVerificationRequired() && !this.emailService.isConfigured()) {
      throw new ServiceUnavailableException(
        'Sign-up is temporarily unavailable: email delivery is not set up on this server, so the confirmation email could not be sent. Please contact support.',
      );
    }
    const existing = await this.usersService.findByEmail(dto.email);
    if (existing) {
      throw new ConflictException('An account with this email already exists.');
    }

    const hashedPassword = await bcrypt.hash(dto.password, SALT_ROUNDS);
    const verificationToken = crypto.randomBytes(32).toString('hex');

    // Prisma's interactive $transaction, analogous to the original release's
    // database transaction wrapping org+founder creation. Called on the
    // tenant-scope-extended client (see constructor comment) so the
    // tx.user.create() below is actually covered by the guard, not just
    // the tx.organization.create() call (Organization isn't tenant-scoped
    // at all, so that part wouldn't matter either way).
    const { organization, user } = await this.scopedPrisma.$transaction(
      async (tx) => {
        // companyName/legalName/contactEmail/signatories are all re-editable
        // later (Organization Settings > Company Profile / Contact
        // Information / Authorized Signatory) — seeded here from what the
        // founder already typed on this form so the Setup Wizard doesn't ask
        // them to retype the same organization name, email, and their own
        // name a second time. legalName is just a starting point (it
        // genuinely differs from the trade name for some orgs) — same as
        // companyName, not locked. `name` (a distinct, non-nullable field
        // the rest of the app treats as the org's internal identifier) is
        // unaffected.
        const organization = await tx.organization.create({
          data: {
            name: dto.organizationName,
            companyName: dto.organizationName,
            legalName: dto.organizationName,
            contactEmail: dto.email,
            // Awaiting a Super Admin's approval unless a Super Admin created it (see register()'s comment).
            platformStatus: preApproved ? 'ACTIVE' : 'PENDING',
            isActive: preApproved,
            signatories: [
              {
                id: crypto.randomUUID(),
                name: dto.name,
                designation: '',
                signatureUrl: null,
                signatureMeta: null,
                isPrimary: true,
              },
            ],
          },
        });
        // The company's employee IDs start with its own initials (Demo Company -> DC-00001) instead of a shared default, so an ID is unique
        // across companies and the employee can sign in with it. A clash with another company's prefix gets a number added (DC2-).
        {
          const prefix = uniqueEmployeeIdPrefix(companyInitials(dto.organizationName), await takenEmployeeIdPrefixes(tx));
          const numbering = (organization.documentNumbering ?? {}) as Record<string, Record<string, unknown>>;
          await tx.organization.update({
            where: { id: organization.id },
            data: { documentNumbering: { ...numbering, employeeId: { ...(numbering.employeeId ?? {}), format: `${prefix}{00000}` } } },
          });
        }
        // Every new org gets all 9 statutory modules pre-seeded (most
        // disabled, payroll_calendar/rounding always enabled) so the
        // future payroll engine's period-aware resolution has a row to
        // resolve from day one — same registration-time integration point
        // as the original release's registerOrganization.
        await this.statutoryConfigService.seedDefaults(tx, organization.id);
        // The founder is Employee #1 of their own org — employeeId
        // generation is an Employees-module concern (row-locked counter on
        // Organization, see EmployeeIdService), reused here rather than
        // duplicated, same as the original release's registerOrganization calling
        // the same generateEmployeeId() every other employee creation path uses.
        const employeeId = await this.employeeIdService.generate(
          tx,
          organization.id,
        );
        const user = await tx.user.create({
          data: {
            organizationId: organization.id,
            employeeId,
            email: dto.email,
            password: hashedPassword,
            name: dto.name,
            role: Role.ADMIN,
            isFounder: true,
            mustChangePassword: false,
            employmentStatus: 'CONFIRMED',
            // A self-registered founder must confirm the address before signing in: registration is public and
            // otherwise anyone could register - and send mail from the platform - with an address they do not own.
            emailVerified: !emailVerificationRequired(),
            emailVerificationToken: emailVerificationRequired()
              ? hashToken(verificationToken)
              : null,
            emailVerificationExpires: emailVerificationRequired()
              ? new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS)
              : null,
          },
        });
        // Every new org starts with the standard leave-type set (Casual,
        // Sick, Earned, Maternity, etc.) instead of an empty Leave Types
        // page — admin can edit/disable/add to these afterward, same
        // registration-time integration point as the statutory defaults
        // above.
        await this.leaveTypesService.seedDefaults(tx, organization.id, user.id);
        // Every new org also starts with the standard salary-component
        // catalog (Basic, HRA, PF, ESI, PT, employer contributions, etc.)
        // instead of an empty Salary Components page and blank payslips.
        await this.salaryComponentsService.seedDefaults(
          tx,
          organization.id,
          user.id,
        );
        // Holiday Calendar intentionally starts EMPTY for a new org — unlike
        // the other seeds above, National Holidays aren't a neutral
        // default; the 3 fixed dates only apply to Indian establishments,
        // so admins add their own rather than getting ones that may not
        // even be correct for them. seedDefaults() is kept on
        // HolidaysService for callers that do want it, just not wired into
        // registration.
        // Every new org also starts with the standard occasion-based email
        // templates (Birthday, Work Anniversary) so HrEventsService has a
        // real template to render from day one, same registration-time
        // integration point as the seeds above.
        await this.emailTemplatesService.seedDefaults(tx, organization.id);
        await this.letterTemplatesService.seedDefaults(tx, organization.id);
        // Every new org also starts with the standard built-in Employee
        // Category set (Management/Executive/Staff/Worker/Support) instead of an
        // empty Employee Categories page — admin can still add custom ones
        // alongside these, same registration-time integration point as the
        // seeds above.
        await this.orgListItemsService.seedDefaults(tx, organization.id);
        // ...and the baseline Document Required checklist (PAN Card, Aadhaar Card, Passport
        // Photo, Educational Certificate), optional until an admin marks them mandatory.
        await this.documentsService.seedDefaults(tx, organization.id);
        // ...and both income-tax regimes' slab sets for the current financial year.
        await this.taxSlabsService.seedDefaults(tx, organization.id);
        return { organization, user };
      },
    );

    // Notify the separate HRMS Control Center (its own DB, own Super Admin
    // auth) the moment the org exists, so it shows up there automatically —
    // no manual "add this org" step. Fire-and-forget: never throws (see
    // ControlCenterClient), so an unreachable/misconfigured Control Center
    // can never fail a customer's registration. Not awaited-and-checked
    // deliberately, same reasoning as the welcome email's error handling
    // below but one step more tolerant, since this integration is optional
    // infrastructure the org's own signup flow doesn't depend on.
    void this.controlCenter.provisionOrg({
      name: organization.name,
      billingEmail: dto.email,
      externalHrmsOrgId: organization.id,
    });

    // Welcome email for the founder account — sent synchronously, right
    // after the account+org transaction commits and before the response
    // goes out, so it's dispatched the moment the account actually exists.
    // The org's very first user, created outside the employees.create()
    // path (which already sends its own welcome email), so this is
    // otherwise the one account-creation path with no email at all.
    // EmailService.send() never throws, so a bad SMTP/Resend config can't
    // fail registration.
    const loginUrl = `${frontendUrl()}/login`;
    const verifyUrl = `${frontendUrl()}/verify-email?token=${verificationToken}`;
    // Built from the shared email components (heading, a real confirm button, next steps), not plain paragraphs.
    const fallbackHtml = founderWelcomeHtml({
      name: user.name,
      companyName: organization.name,
      loginUrl,
      verifyUrl: emailVerificationRequired() ? verifyUrl : null,
      awaitingApproval: !preApproved,
    });
    // Platform-level email (D'RectHR welcoming the org's founder) — never
    // seeded as an org-editable template (see EmailTemplatesService.
    // seedDefaults), so this always renders the fallback below, shelled
    // with D'RectHR's own branding (see applyShell's FOUNDER_ACCOUNT_WELCOME
    // special case), not the org's.
    const founderRendered = await this.emailTemplatesService.renderOccasion(
      organization.id,
      'FOUNDER_ACCOUNT_WELCOME',
      {
        employeeName: user.name,
        companyName: organization.name,
        loginUrl,
        verifyUrl,
      },
      {
        subject: `Welcome to ${organization.name} HRMS — your account is ready`,
        html: fallbackHtml,
      },
    );
    const sent = await this.emailService.send({
      organizationId: organization.id,
      to: user.email,
      subject: founderRendered.subject,
      html: founderRendered.html,
    });
    // A delivery that failed after the account exists is not left silent: say so, and the confirmation page can
    // send a new link (POST /auth/resend-verification).
    const confirmationEmailSent = !emailVerificationRequired() || !sent.dryRun;

    return {
      organizationId: organization.id,
      userId: user.id,
      confirmationEmailSent,
      awaitingApproval: !preApproved,
      message: preApproved
        ? !emailVerificationRequired()
          ? 'Account created. You can now log in.'
          : confirmationEmailSent
            ? 'Account created. Check your email and confirm your address to activate it, then log in.'
            : 'Account created, but the confirmation email could not be sent. Request a new link from the confirmation page.'
        : !emailVerificationRequired()
          ? 'Account created. It is awaiting approval. We will email you as soon as it is approved, and you can log in after that.'
          : confirmationEmailSent
            ? 'Account created. Check your email and confirm your address. Your account is then reviewed, and we will email you as soon as it is approved so you can log in.'
            : 'Account created, but the confirmation email could not be sent. Request a new link from the confirmation page. Your account is then reviewed, and we will email you as soon as it is approved.',
    };
  }

  async login(
    dto: LoginDto,
    meta: { ip?: string; userAgent?: string; clientType?: ClientType },
  ): Promise<IssuedTokens & { user: AuthUserDto }> {
    // Sign in with an email, or with an employee ID (company ID prefixes are unique, so an ID names one person). An ID that two older
    // companies still share cannot be told apart, and the person is asked to use their email.
    let user: User | null;
    if (dto.email.includes('@')) {
      user = await this.usersService.findByEmail(dto.email);
    } else {
      const matches = await this.usersService.findByEmployeeId(dto.email);
      if (matches.length > 1) {
        throw new BadRequestException('This employee ID is shared by more than one company. Please sign in with your email address.');
      }
      user = matches[0] ?? null;
    }
    // Exited employees are refused even if isActive was somehow left true.
    if (
      !user ||
      !user.isActive ||
      LOGIN_BLOCKED_STATUSES.includes(user.employmentStatus)
    ) {
      // Spend the same bcrypt time a real attempt would, so a missing or closed account cannot be told apart from a
      // wrong password by how long the answer took.
      await bcrypt.compare(dto.password, await decoyPasswordHash());
      throw new UnauthorizedException('Invalid email or password.');
    }

    // Locked accounts are rejected BEFORE the password is checked, and a
    // rejection here does not extend the lock — otherwise a bot hammering
    // the endpoint would keep a legitimate user locked out indefinitely.
    //
    // The message is deliberately the same generic one used for a bad
    // password: this codebase keeps auth responses non-enumerable (see the
    // matching forgot-password behaviour), and a distinct "account locked"
    // reply would confirm that an email exists. A locked-out legitimate user
    // still has a self-service way back in — completing a password reset
    // clears the lock (see resetPassword below).
    // A lock exists to stop guessing, but anyone can trigger it for someone else's account by failing 10 times. An
    // address this account has successfully signed in from recently is therefore still allowed to try (and, with the
    // right password, to clear the lock), so a stranger cannot lock the owner out of their usual place.
    const lockedNow = !!user.lockedUntil && user.lockedUntil > new Date();
    const knownAddress = lockedNow
      ? await this.signedInFromRecently(user, meta.ip)
      : false;
    if (lockedNow && !knownAddress) {
      await bcrypt.compare(dto.password, await decoyPasswordHash());
      throw new UnauthorizedException('Invalid email or password.');
    }

    const valid = await bcrypt.compare(dto.password, user.password);
    if (!valid) {
      const { locked } = await this.usersService.recordFailedLogin(
        user,
        LOGIN_MAX_FAILED_ATTEMPTS,
        LOGIN_LOCKOUT_MINUTES,
      );
      if (locked) {
        await this.auditLogService.log({
          actorId: user.id,
          actorRole: user.role,
          action: 'LOGIN_LOCKED',
          module: 'AUTH',
          organizationId: user.organizationId,
          ipAddress: meta.ip ?? '',
          details: { lockoutMinutes: LOGIN_LOCKOUT_MINUTES },
        });
      }
      throw new UnauthorizedException('Invalid email or password.');
    }

    // Always runs (not only when the loaded row showed failures): it is the
    // atomic re-check that a concurrent burst of wrong guesses didn't lock
    // the account while this request's bcrypt compare was in flight.
    const stillUnlocked = knownAddress
      ? await this.usersService.clearLoginLock(user.id, user.organizationId)
      : await this.usersService.clearLoginFailuresIfUnlocked(
          user.id,
          user.organizationId,
        );
    if (!stillUnlocked) {
      throw new UnauthorizedException('Invalid email or password.');
    }
    // Only someone who proved the password learns that their access has ended with their last working day.
    if (user.exitDate && exitAccessEnded(user.exitDate, await this.usersService.organizationToday(user.organizationId))) {
      throw new UnauthorizedException(EXIT_ACCESS_ENDED_MESSAGE);
    }
    // Only someone who proved the password learns the organisation is switched off.
    if (!(await this.usersService.isOrganizationActive(user.organizationId))) {
      throw new UnauthorizedException(await this.usersService.organizationBlockedMessage(user.organizationId));
    }
    // Maintenance (Control Panel): only someone who proved the password learns it, and allowlisted accounts still get in.
    await this.maintenance?.assertOpenFor(user.email);
    // The company's sign-in method (Policies > Sign-in): only someone who proved the password is told which way to sign in.
    const orgRow = await this.scopedPrisma.organization.findFirst({ where: { id: user.organizationId }, select: { policies: true } });
    const loginPolicy = readLoginPolicy(orgRow?.policies);
    const refusal = loginRefusal(loginPolicy, dto.email.includes('@'), !isPlaceholderEmail(user.email));
    if (refusal) throw new UnauthorizedException(refusal);
    // Only someone who proved the password learns that the address is still unconfirmed.
    if (!user.emailVerified) {
      throw new UnauthorizedException(
        'Please confirm your email address first - open the link we emailed you (check spam), or request a new one from the confirmation page.',
      );
    }
    await this.usersService.updateLastLogin(user.id, user.organizationId);
    // One live session per kind of device: this sign-in ends an earlier one on the same kind (web or mobile).
    const sessionId = await this.startSession(user.id, user.organizationId, meta.clientType ?? 'web');
    const tokens = await this.issueTokenPair(
      user.id,
      user.organizationId,
      user.role,
      meta,
      undefined,
      sessionId,
    );
    await this.auditLogService.log({
      actorId: user.id,
      actorRole: user.role,
      action: 'LOGIN',
      module: 'AUTH',
      organizationId: user.organizationId,
      ipAddress: meta.ip ?? '',
    });

    return {
      ...tokens,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organizationId: user.organizationId,
        mustChangePassword: user.mustChangePassword,
        loginMethod: loginPolicy.method,
      },
    };
  }

  // Whether this account signed in successfully from this address in the last 30 days (recorded in the audit log).
  private async signedInFromRecently(
    user: { id: string; organizationId: string },
    ip: string | undefined,
  ): Promise<boolean> {
    if (!ip) return false;
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const hit = await this.scopedPrisma.auditLog.findFirst({
      where: {
        organizationId: user.organizationId,
        actorId: user.id,
        action: 'LOGIN',
        ipAddress: ip,
        createdAt: { gte: since },
      },
      select: { id: true },
    });
    return !!hit;
  }

  async refresh(
    rawToken: string,
    meta: { ip?: string; userAgent?: string; clientType?: ClientType },
  ): Promise<IssuedTokens> {
    const tokenHash = hashToken(rawToken);
    const existing = await this.findRefreshTokenByHash(tokenHash);

    if (!existing) {
      throw new UnauthorizedException('Refresh token is invalid or expired.');
    }
    // This sign-in was ended by a newer one on the same kind of device: say so, plainly.
    if (existing.sessionId) {
      const session = await this.scopedPrisma.authSession.findFirst({
        where: { id: existing.sessionId, organizationId: existing.organizationId },
        select: { endedAt: true, endedReason: true, createdAt: true },
      });
      const org = await this.scopedPrisma.organization.findFirst({ where: { id: existing.organizationId }, select: { policies: true } });
      const maxHours = readSessionPolicy(org?.policies).maxHours;
      if (session && !session.endedAt && maxHours > 0 && Date.now() - session.createdAt.getTime() > maxHours * 3600 * 1000) {
        await this.scopedPrisma.authSession.updateMany({
          where: { id: existing.sessionId, organizationId: existing.organizationId, endedAt: null },
          data: { endedAt: new Date(), endedReason: 'session_expired' },
        });
        throw new UnauthorizedException(SESSION_EXPIRED_MESSAGE);
      }
      if (session?.endedAt) {
        throw new UnauthorizedException(
          session.endedReason === 'signed_in_elsewhere' ? SIGNED_IN_ELSEWHERE_MESSAGE : 'Refresh token is invalid or expired.',
        );
      }
    }
    // Reuse detection: a token that was already rotated (replacedByTokenHash
    // set) being presented again means it leaked — either the attacker or
    // the legitimate client is replaying it. We can't tell which, so every
    // token descended from it is revoked and both parties must log in again.
    // A replay within REFRESH_REUSE_GRACE_MS of the rotation is treated as a
    // benign race instead (two browser tabs sharing the cookie refreshing at
    // the same moment) — still a 401, but it doesn't log out the other tab.
    if (existing.revokedAt) {
      if (Date.now() - existing.revokedAt.getTime() > REFRESH_REUSE_GRACE_MS) {
        await this.revokeTokenFamily(existing);
      }
      throw new UnauthorizedException('Refresh token is invalid or expired.');
    }
    if (existing.expiresAt < new Date()) {
      throw new UnauthorizedException('Refresh token is invalid or expired.');
    }

    const user = await this.usersService.findByIdInOrg(
      existing.userId,
      existing.organizationId,
    );
    if (
      !user ||
      !user.isActive ||
      LOGIN_BLOCKED_STATUSES.includes(user.employmentStatus)
    ) {
      throw new UnauthorizedException('Refresh token is invalid or expired.');
    }

    if (user.exitDate && exitAccessEnded(user.exitDate, await this.usersService.organizationToday(user.organizationId))) {
      throw new UnauthorizedException(EXIT_ACCESS_ENDED_MESSAGE);
    }

    // Rotation: revoke the presented token and mint a brand-new one, rather
    // than reusing it — the original release had no refresh tokens at all, so
    // this is new ground, and rotation-on-use is the standard mitigation
    // against a leaked refresh token being replayed indefinitely.
    //
    // Revoke-first compare-and-swap: the presented token is revoked (and
    // linked to its successor) only if it is still unrevoked at write time.
    // Previously the revokedAt check above and an unconditional update ran
    // around the issuance, so concurrent refreshes with one token each
    // minted their own new pair. Of N concurrent requests exactly one now
    // sees count === 1; the rest 401 without issuing anything.
    if (!(await this.usersService.isOrganizationActive(user.organizationId))) {
      throw new UnauthorizedException(await this.usersService.organizationBlockedMessage(user.organizationId));
    }

    const rawRefreshToken = generateRefreshToken();
    const { count } = await this.scopedPrisma.refreshToken.updateMany({
      where: {
        id: existing.id,
        organizationId: existing.organizationId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
        replacedByTokenHash: hashToken(rawRefreshToken),
      },
    });
    if (count === 0) {
      throw new UnauthorizedException('Refresh token is invalid or expired.');
    }

    return this.issueTokenPair(
      user.id,
      user.organizationId,
      user.role,
      meta,
      rawRefreshToken,
      existing.sessionId ?? undefined,
    );
  }

  // Walks the rotation chain forward from a replayed token
  // (replacedByTokenHash -> that token's replacedByTokenHash -> ...) and
  // revokes every still-live descendant. Bounded so a corrupt chain can't
  // loop forever.
  private async revokeTokenFamily(token: {
    id: string;
    userId: string;
    organizationId: string;
    replacedByTokenHash: string | null;
  }): Promise<void> {
    const { organizationId } = token;
    const now = new Date();
    const seen = new Set<string>();
    let nextHash = token.replacedByTokenHash;
    let revoked = 0;
    for (let hops = 0; nextHash && hops < 10_000; hops++) {
      if (seen.has(nextHash)) break;
      seen.add(nextHash);
      const child = await this.scopedPrisma.refreshToken.findFirst({
        where: { tokenHash: nextHash, organizationId },
        select: { id: true, replacedByTokenHash: true },
      });
      if (!child) break;
      const { count } = await this.scopedPrisma.refreshToken.updateMany({
        where: { id: child.id, organizationId, revokedAt: null },
        data: { revokedAt: now },
      });
      revoked += count;
      nextHash = child.replacedByTokenHash;
    }
    if (revoked > 0) {
      await this.auditLogService.log({
        actorId: token.userId,
        action: 'REFRESH_TOKEN_REUSE_DETECTED',
        module: 'AUTH',
        organizationId,
        targetId: token.id,
        details: { revokedDescendants: revoked },
      });
    }
  }

  async logout(rawToken: string): Promise<void> {
    const tokenHash = hashToken(rawToken);
    const existing = await this.findRefreshTokenByHash(tokenHash);
    if (!existing || existing.revokedAt) return; // idempotent — original release's forgot-password has the same "don't reveal state" spirit
    await this.scopedPrisma.refreshToken.updateMany({
      where: { id: existing.id, organizationId: existing.organizationId },
      data: { revokedAt: new Date() },
    });
    if (existing.sessionId) {
      await this.scopedPrisma.authSession.updateMany({
        where: { id: existing.sessionId, organizationId: existing.organizationId, endedAt: null },
        data: { endedAt: new Date(), endedReason: 'logout' },
      });
    }
  }

  /** Starts a sign-in: ends the person's earlier live sessions of the same kind (and their refresh tokens), then opens a new one. */
  private async startSession(userId: string, organizationId: string, clientType: ClientType): Promise<string> {
    const live = await this.scopedPrisma.authSession.findMany({
      where: { userId, organizationId, clientType, endedAt: null },
      select: { id: true },
    });
    if (live.length) {
      const ids = live.map((s) => s.id);
      const now = new Date();
      await this.scopedPrisma.authSession.updateMany({
        where: { id: { in: ids }, organizationId },
        data: { endedAt: now, endedReason: 'signed_in_elsewhere' },
      });
      await this.scopedPrisma.refreshToken.updateMany({
        where: { userId, organizationId, sessionId: { in: ids }, revokedAt: null },
        data: { revokedAt: now },
      });
    }
    const created = await this.scopedPrisma.authSession.create({ data: { userId, organizationId, clientType } });
    return created.id;
  }

  async me(userId: string, organizationId: string) {
    // Includes department/reportingManager/workLocation names — the
    // self-service "My Profile" page shows these org-context facts about
    // the caller's own record (mirrors EmployeeFullProfile's own include
    // for the HR/Admin view of another employee), which plain scalar
    // fields alone (departmentId etc.) can't render without a second
    // lookup.
    const user = await this.scopedPrisma.user.findFirst({
      where: { id: userId, organizationId },
      include: {
        department: { select: { id: true, name: true } },
        reportingManager: {
          select: { id: true, name: true, employeeId: true },
        },
        workLocation: { select: { id: true, name: true } },
        // The sister-company name shown on the profile (null for a company with none).
        brand: { select: { id: true, name: true } },
      },
    });
    if (!user) throw new UnauthorizedException();
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- discarding the hash + one-time token fields deliberately
    const { password, resetPasswordToken, resetPasswordExpires, emailVerificationToken, emailVerificationExpires, ...safe } =
      user;
    // Sister companies switched off: the company name is not shown, whatever tag the person carries.
    if (safe.brand && !(await sisterCompaniesOn(organizationId))) safe.brand = null;
    // Whether this user must take a selfie to check in/out (their own
    // setting, else the org's) — the mobile app uses it to skip the camera.
    const org = await this.scopedPrisma.organization.findFirst({
      where: { id: organizationId },
      select: { orgPayrollAttendancePrefs: true, policies: true, employmentStatusConfig: true },
    });
    // What the company calls this person's employment status (the mobile app shows it as it is).
    (safe as Record<string, unknown>).employmentStatusLabel = statusLabel(org?.employmentStatusConfig, user.employmentStatus, user.employmentStatusKey);
    (safe as Record<string, unknown>).loginMethod = readLoginPolicy(org?.policies).method;
    const selfieRequired = isSelfieRequired(
      user.selfieRequirement,
      org?.orgPayrollAttendancePrefs,
    );
    // What location the app must take for a punch (their own setting, else the org's): ENFORCED / RECORD_ONLY /
    // NOT_NEEDED. The mobile app reads the GPS only when it is not NOT_NEEDED.
    // No selfie for this person: the location is still taken (see locationModeForPunch).
    const locationMode = locationModeForPunch(
      resolveLocationMode(user.locationRequirement, org?.orgPayrollAttendancePrefs),
      selfieRequired,
    );
    // How this person marks attendance (their own setting, else the company's): MOBILE, BIOMETRIC or BOTH. The mobile app hides
    // its punch for BIOMETRIC.
    const punchMethod = resolveAttendanceMethod(user.attendanceMethod, org?.orgPayrollAttendancePrefs);
    (safe as Record<string, unknown>).hasEmail = !isPlaceholderEmail(safe.email);
    // profileImage is a durable relativeKey (never a signed URL — see
    // file-token.ts), so it's signed fresh on every read. This is what
    // AuthContext's `user` (and so the header avatar) holds for the whole
    // session — SESSION_ASSET_TTL_SECONDS, not the short-lived default,
    // or it silently 404s mid-session.
    if (safe.profileImage) {
      safe.profileImage = `/files/${signFileToken(safe.organizationId, safe.profileImage, SESSION_ASSET_TTL_SECONDS)}`;
    }
    if (safe.personalData && typeof safe.personalData === 'object') {
      // PAN / Aadhaar / UAN / bank account masked, as in every other response (see REVEALABLE_KEYS).
      safe.personalData = signPersonalDataFileUrls(
        maskRevealable(safe.personalData as Record<string, unknown>),
        safe.organizationId,
        { contactNumber: safe.contactNumber, profileImage: safe.profileImage },
      ) as unknown as typeof safe.personalData;
    }
    // The extra reporting managers' names, for the profile screens (the primary is `reportingManager`).
    const additionalReportingManagers = user.additionalReportingManagerIds.length
      ? await this.scopedPrisma.user.findMany({
          where: { id: { in: user.additionalReportingManagerIds }, organizationId },
          select: { id: true, name: true, employeeId: true },
        })
      : [];
    // The profile form marks UAN required when PF applies to this person (company PF on, employee category covered).
    // What is switched on today (a version switched off in Statutory Compliance counts as off).
    const payrollSettings = await statutorySwitchesToday(this.scopedPrisma, organizationId);
    const pranRequired = pranRequiredFor({ npsEnabled: payrollSettings?.npsEnabled ?? false, personalData: user.personalData });
    const uanRequired = uanRequiredFor({
      pfEnabled: payrollSettings?.pfEnabled ?? false,
      employeeType: user.employeeType,
    });
    // Aadhaar is required only where PF or ESI applies to this person.
    const aadhaarRequired = aadhaarRequiredFor({
      pfEnabled: payrollSettings?.pfEnabled ?? false,
      esiEnabled: payrollSettings?.esiEnabled ?? false,
      employeeType: user.employeeType,
    });
    return {
      ...safe,
      selfieRequired,
      locationMode,
      punchMethod,
      additionalReportingManagers,
      uanRequired,
      pranRequired,
      aadhaarRequired,
    };
  }

  // Never reveals whether the email exists — same response either way.
  // Ported from the original release's forgotPassword exactly (32-byte raw
  // token mailed to the user, SHA-256 hash stored, 30-minute expiry).
  async verifyEmail(dto: VerifyEmailDto): Promise<{ message: string }> {
    const tokenHash = hashToken(dto.token);
    type FindFirstArgs = Parameters<typeof this.scopedPrisma.user.findFirst>[0];
    // The organisation is unknown at this point (the link carries only the token), the same case as password reset.
    const user = await this.scopedPrisma.user.findFirst({
      where: { emailVerificationToken: tokenHash },
      __tenantScopeBypass: true,
    } as unknown as FindFirstArgs);
    if (
      !user ||
      !user.emailVerificationExpires ||
      user.emailVerificationExpires < new Date()
    ) {
      throw new BadRequestException(
        'This confirmation link is invalid or has expired. Request a new one from the login page.',
      );
    }
    await this.scopedPrisma.user.updateMany({
      where: { id: user.id, organizationId: user.organizationId },
      data: {
        emailVerified: true,
        emailVerificationToken: null,
        emailVerificationExpires: null,
      },
    });
    await this.auditLogService.log({
      actorId: user.id,
      actorRole: user.role,
      action: 'EMAIL_VERIFIED',
      module: 'AUTH',
      organizationId: user.organizationId,
    });
    return { message: 'Email confirmed. You can now log in.' };
  }

  async resendVerification(
    dto: ResendVerificationDto,
  ): Promise<{ message: string }> {
    const generic = {
      message:
        'If that address is awaiting confirmation, a new link has been sent.',
    };
    const user = await this.usersService.findByEmail(dto.email);
    if (!user || user.emailVerified || !user.isActive) return generic;
    const rawToken = crypto.randomBytes(32).toString('hex');
    await this.scopedPrisma.user.updateMany({
      where: { id: user.id, organizationId: user.organizationId },
      data: {
        emailVerificationToken: hashToken(rawToken),
        emailVerificationExpires: new Date(
          Date.now() + EMAIL_VERIFICATION_TTL_MS,
        ),
      },
    });
    const verifyUrl = `${frontendUrl()}/verify-email?token=${rawToken}`;
    // Same platform shell (D'RectHR header and footer) as the welcome email, and the same components - this used to be
    // sent as bare paragraphs with no shell at all.
    const confirm = await this.emailTemplatesService.renderOccasion(
      user.organizationId,
      'FOUNDER_ACCOUNT_WELCOME',
      { employeeName: user.name, verifyUrl },
      {
        subject: 'Confirm your email address',
        html: confirmEmailHtml({ name: user.name, verifyUrl }),
      },
    );
    await this.emailService.send({
      organizationId: user.organizationId,
      to: user.email,
      subject: confirm.subject,
      html: confirm.html,
    });
    return generic;
  }

  async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    const user = await this.usersService.findByEmail(dto.email);
    if (user) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      await this.scopedPrisma.user.updateMany({
        where: { id: user.id, organizationId: user.organizationId },
        data: {
          resetPasswordToken: hashToken(rawToken),
          resetPasswordExpires: new Date(Date.now() + RESET_TOKEN_TTL_MS),
        },
      });

      const resetUrl = `${frontendUrl()}/reset-password/${rawToken}`;
      const org = await this.scopedPrisma.organization.findFirst({
        where: { id: user.organizationId },
        select: { companyName: true },
      });
      const companyName = org?.companyName || 'the company';
      const fallbackHtml = `<p>Hello ${escapeHtml(user.name)},</p><p>Click the link below to reset your password. This link expires in 15 minutes.</p><p><a href="${resetUrl}">${resetUrl}</a></p>`;
      const rendered = await this.emailTemplatesService.renderOccasion(
        user.organizationId,
        'PASSWORD_RESET',
        { employeeName: user.name, companyName, resetUrl },
        { subject: `${companyName} HRMS - Password Reset`, html: fallbackHtml },
      );
      await this.emailService.send({
        organizationId: user.organizationId,
        to: user.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    }
    return { message: FORGOT_PASSWORD_GENERIC_MESSAGE };
  }

  // Whether an emailed set-password / reset link can still be used, so the page can say "expired" as soon as the link
  // is opened (and again on a second click) instead of letting the person type a password first. Same single vague
  // answer for unknown, used and expired tokens.
  async resetLinkStatus(token: string): Promise<{ valid: boolean }> {
    const user = await this.usersService.findByResetToken(hashToken(token));
    return {
      valid:
        !!user &&
        !!user.resetPasswordExpires &&
        user.resetPasswordExpires >= new Date(),
    };
  }

  // One vague error for both "invalid" and "expired" — deliberately
  // doesn't distinguish, same as the original release. Also revokes every
  // active refresh token for the account (an enhancement beyond the old
  // system, which had no session concept to revoke) so a compromised
  // session doesn't survive a password reset.
  async resetPassword(dto: ResetPasswordDto): Promise<{ message: string }> {
    const tokenHash = hashToken(dto.token);
    const user = await this.usersService.findByResetToken(tokenHash);
    if (
      !user ||
      !user.resetPasswordExpires ||
      user.resetPasswordExpires < new Date()
    ) {
      throw new BadRequestException('Reset link is invalid or has expired.');
    }

    // The new password has to be a different one: a reset that hands back the same password changes nothing and
    // would use up the single-use link. The link stays valid, so the person can simply choose another.
    if (await bcrypt.compare(dto.password, user.password)) {
      throw new BadRequestException(SAME_PASSWORD_MESSAGE);
    }

    const hashedPassword = await bcrypt.hash(dto.password, SALT_ROUNDS);
    await this.scopedPrisma.$transaction([
      this.scopedPrisma.user.updateMany({
        where: { id: user.id, organizationId: user.organizationId },
        data: {
          password: hashedPassword,
          passwordChangedAt: new Date(),
          resetPasswordToken: null,
          resetPasswordExpires: null,
          mustChangePassword: false,
          // Completing a reset is the self-service way out of a brute-force
          // lockout — the owner proved control of the mailbox, so there is
          // nothing left to protect against here.
          failedLoginAttempts: 0,
          lockedUntil: null,
          // The link was delivered to the address on the account, so the owner has also proved it is theirs. Without
          // this a founder whose confirmation email was missed or expired could reset the password and still be
          // refused at login ("confirm your email first"), however many times they reset.
          emailVerified: true,
          emailVerificationToken: null,
          emailVerificationExpires: null,
        },
      }),
      this.scopedPrisma.refreshToken.updateMany({
        where: {
          userId: user.id,
          organizationId: user.organizationId,
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      }),
    ]);

    this.sendPasswordChangedEmail(user);

    return { message: 'Password updated successfully. Please log in.' };
  }

  // Shared by the mandatory first-login flow (mustChangePassword=true) and
  // a routine voluntary password change from the Profile page — same
  // endpoint the original release used for both. Reads mustChangePassword before
  // clearing it so the welcome email below only fires on the actual
  // first-time change, not every subsequent password update.
  async changePassword(
    userId: string,
    organizationId: string,
    dto: ChangePasswordDto,
    meta: { ip?: string; userAgent?: string; clientType?: ClientType } = {},
  ): Promise<
    {
      message: string;
      // How many other sessions were signed out by this change, and where the confirmation notice was sent
      // (masked) - shown on the confirmation dialog so the user knows what just happened.
      otherSessionsSignedOut: number;
      confirmationEmail: string | null;
    } & IssuedTokens
  > {
    const user = await this.usersService.findByIdInOrg(userId, organizationId);
    if (!user) throw new UnauthorizedException();

    const valid = await bcrypt.compare(dto.currentPassword, user.password);
    if (!valid) {
      throw new BadRequestException('Current password is incorrect.');
    }

    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException(SAME_PASSWORD_MESSAGE);
    }
    const wasFirstTimeChange = user.mustChangePassword;
    const hashedPassword = await bcrypt.hash(dto.newPassword, SALT_ROUNDS);
    // Revoke every active refresh token on a voluntary password change too,
    // same as resetPassword — otherwise a session hijacked via a leaked
    // refresh token would survive the very password change meant to shut
    // it out, since that token never expires on its own for
    // REFRESH_TOKEN_TTL_DAYS.
    const [, revokedTokens] = await this.scopedPrisma.$transaction([
      this.scopedPrisma.user.updateMany({
        where: { id: user.id, organizationId: user.organizationId },
        data: {
          password: hashedPassword,
          mustChangePassword: false,
          passwordChangedAt: new Date(),
          // A set-password / reset link that is still outstanding dies with this change: the password has been set
          // another way, so the emailed link must not work a second time.
          resetPasswordToken: null,
          resetPasswordExpires: null,
        },
      }),
      this.scopedPrisma.refreshToken.updateMany({
        where: {
          userId: user.id,
          organizationId: user.organizationId,
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      }),
    ]);

    // Every refresh token was just revoked, including the one backing THIS session. Without a replacement the
    // caller stays signed in only until the current access token expires and is then logged out — which is
    // exactly what hit every new user (the first login forces this change). Mint a fresh pair for the
    // session that made the change; every other session stays signed out.
    const sessionId = await this.startSession(user.id, user.organizationId, meta.clientType ?? 'web');
    const tokens = await this.issueTokenPair(
      user.id,
      user.organizationId,
      user.role,
      meta,
      undefined,
      sessionId,
    );

    if (wasFirstTimeChange) {
      // Best-effort, fire-and-forget — a send failure must never fail the
      // password change itself, same as the original release. Wrapped in an
      // async IIFE (rather than a plain .then chain) since rendering the
      // occasion template is itself async, but the outer call still isn't
      // awaited — same fire-and-forget shape as before.
      (async () => {
        const fallbackHtml = `<p>Hello ${escapeHtml(user.name)},</p><p>Your account is now active. From here on, all HRMS communication — leave approvals, payslips, announcements, and more — will be sent to this address (${user.email}).</p>`;
        const rendered = await this.emailTemplatesService.renderOccasion(
          user.organizationId,
          'ACCOUNT_ACTIVATED',
          { employeeName: user.name, email: user.email },
          { subject: 'Welcome to your HRMS account', html: fallbackHtml },
        );
        await this.emailService.send({
          organizationId: user.organizationId,
          to: user.email,
          subject: rendered.subject,
          html: rendered.html,
        });
      })().catch((err: Error) => {
        this.logger.error(
          `Failed to send welcome email: ${err.message}`,
          err.stack,
        );
      });
    }

    // A routine voluntary change gets a security notice; the first-login change above already
    // sends the (friendlier) account-activated email, so it doesn't get both.
    if (!wasFirstTimeChange) this.sendPasswordChangedEmail(user);

    return {
      message: 'Password changed successfully.',
      // The revoked set includes this session's own token (re-issued above), so it is not "another" session.
      otherSessionsSignedOut: Math.max(0, revokedTokens.count - 1),
      confirmationEmail: maskEmail(user.email),
      ...tokens,
    };
  }

  // Best-effort, fire-and-forget security notice — a send failure must never fail the password
  // change/reset itself. Never includes the password; the timestamp is UTC so it is unambiguous
  // regardless of the reader's timezone.
  private sendPasswordChangedEmail(user: {
    name: string;
    email: string;
    organizationId: string;
  }): void {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const hour12 = d.getUTCHours() % 12 || 12;
    const changedAt = `${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}, ${pad(hour12)}:${pad(d.getUTCMinutes())} ${d.getUTCHours() >= 12 ? 'PM' : 'AM'} UTC`;
    void (async () => {
      const variables = { employeeName: user.name, changedAt };
      const rendered = await this.emailTemplatesService.renderOccasion(
        user.organizationId,
        'PASSWORD_CHANGED',
        variables,
        this.emailTemplatesService.defaultFor('PASSWORD_CHANGED', variables),
      );
      await this.emailService.send({
        organizationId: user.organizationId,
        to: user.email,
        subject: rendered.subject,
        html: rendered.html,
      });
    })().catch((err: Error) => {
      this.logger.error(
        `Failed to send password-changed email: ${err.message}`,
        err.stack,
      );
    });
  }

  private async issueTokenPair(
    userId: string,
    organizationId: string,
    role: Role,
    meta: { ip?: string; userAgent?: string; clientType?: ClientType },
    // refresh() pre-generates the new raw token so its hash can be linked
    // (replacedByTokenHash) in the same guarded write that revokes the old one.
    rawRefreshToken: string = generateRefreshToken(),
    sessionId?: string,
  ): Promise<IssuedTokens> {
    const payload: JwtPayload = {
      sub: userId,
      organizationId,
      role,
      jti: crypto.randomUUID(),
      ...(sessionId ? { sid: sessionId } : {}),
    };
    // expiresIn takes seconds (a plain number) rather than re-parsing the
    // env string here too — ACCESS_TOKEN_TTL_SECONDS already did that once.
    const accessToken = await this.jwt.signAsync(payload as object, {
      secret: process.env.JWT_ACCESS_SECRET,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    });

    const expiresAt = new Date(
      Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    );
    await this.scopedPrisma.refreshToken.create({
      data: {
        userId,
        organizationId,
        tokenHash: hashToken(rawRefreshToken),
        expiresAt,
        createdByIp: meta.ip,
        userAgent: meta.userAgent,
        sessionId,
      },
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  /**
   * Shared by refresh() and logout(). The lookup isn't organizationId-
   * scoped up front — we don't know the org yet from an opaque token —
   * which is the same class of tenant-unknown lookup as an email lookup,
   * so it uses the bypass deliberately; every subsequent operation on the
   * result is then scoped by the row's own organizationId.
   *
   * Prisma's generated findFirst arg type has a `[key: string]: never`
   * excess-property guard, so `__tenantScopeBypass` can't be added via a
   * plain intersection — the through-unknown cast is the deliberate,
   * narrow escape hatch for exactly this one extension-only field.
   */
  private findRefreshTokenByHash(tokenHash: string) {
    type FindFirstArgs = Parameters<
      typeof this.scopedPrisma.refreshToken.findFirst
    >[0];
    const args = {
      where: { tokenHash },
      __tenantScopeBypass: true,
    } as unknown as FindFirstArgs;
    return this.scopedPrisma.refreshToken.findFirst(args);
  }
}

function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('hex');
}

export function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}
