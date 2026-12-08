// Purpose: Manages the employee-profile "extras" — personal data, probation decisions, documents, and
// assets — kept separate from EmployeesService's core CRUD.
// Responsibilities: Owns updatePersonalData (deep-merge, not overwrite), probationDecision (status +
// history + timeline event), and document/asset lifecycle; delegates timeline logging and
// notification/email delivery to their respective services.
// Important: assertSelfOrHr() gates personal-data/document/asset self-service so a non-HR actor can only
// touch their own profile; getFullProfile() is the HR/Admin-only variant that returns everything, unlike
// the password-stripped-only view elsewhere.
import { statutorySwitchesToday } from '../statutory-config/statutory-switches';
import { markOpenPayrollStale } from '../payroll/payroll-period-guard';
import { profileScore, withAccountFields, withRootGender } from './profile-score';
import { LettersService } from '../letters/letters.service';
import { handleEventLetter, sendLetterQuietly } from '../letters/auto-letter';
import { todayInOrgTz } from '../common/org-date';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Logger,
  Optional,
} from '@nestjs/common';
import { LeaveBalanceService } from '../leave-balances/leave-balance.service';
import {
  EmployeeDocument,
  EmployeeDocumentCategory,
  EmployeeDocumentStatus,
  EmploymentStatus,
  NotificationCategory,
  Prisma,
  Role,
  User,
} from '@prisma/client';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { deleteStoredFile } from '../files/delete-stored-file';
import { isKeyAllowedForOrg, signFileToken, signProfilePhotoLink } from '../files/file-token';
import { toSafe } from './to-safe';
import { PrivacyAuditService } from '../privacy/privacy-audit.service';
import { auditSensitive } from '../common/sensitive-audit';
import { EmployeeTimelineService } from '../employee-timeline/employee-timeline.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { sendOccasionEmail } from '../email-templates/send-occasion-email';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EXIT_STATUSES } from './employees.service';
import { UpdatePersonalDataDto } from './dto/update-personal-data.dto';
import { ProbationDecisionDto } from './dto/probation-decision.dto';
import { CreateEmployeeDocumentDto } from './dto/create-employee-document.dto';
import { ReviewEmployeeDocumentDto } from './dto/review-employee-document.dto';
import { SetDocumentVisibilityDto } from './dto/set-document-visibility.dto';
import { CreateEmployeeAssetDto } from './dto/create-employee-asset.dto';
import { UpdateEmployeeAssetDto } from './dto/update-employee-asset.dto';
import {
  isMaskedEcho,
  REVEALABLE_KEYS,
  type RevealableKey, withoutPrivateRecords } from './personal-data-mask';
import {
  areMandatoryDocumentsUploaded,
  assertValidDates,
  assertPersonalDataShape,
  assertValidIdentifiers,
  assertContactNumbersDistinct,
  CONTACT_NUMBER_KEYS,
  mergePersonalData,
  uanRequiredFor,
  aadhaarRequiredFor,
  pranRequiredFor,
} from './personal-data';
import { assertNotSelfApproval, inReviewerScope } from '../common/dept-scope';

import { dmyText } from '../payroll/format-date';
import { orgToday } from '../common/org-today';
type Actor = Omit<User, 'password'>;

const HR_ROLES: Role[] = [Role.ADMIN, Role.HR];

// Reduces a bank field to a change-detection/audit-safe form — the last 4
// characters plus its length, never the value itself. Good enough to tell
// "did this actually change" and "roughly what changed to/from" in an
// audit trail without persisting a second plaintext copy of the account
// number anywhere.
function maskTail(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  return value.length <= 4
    ? `(${value.length} chars)`
    : `…${value.slice(-4)} (${value.length} chars)`;
}

// EmployeeDocument.fileUrl stores a durable relativeKey (never a signed
// URL — see file-token.ts), so every response that surfaces one signs it
// fresh, same pattern as PolicyDocument's withSignedUrl.
function withSignedFileUrl<T extends EmployeeDocument>(doc: T): T {
  if (!doc.fileUrl) return doc;
  return {
    ...doc,
    fileUrl: `/files/${signFileToken(doc.organizationId, doc.fileUrl)}`,
  };
}

@Injectable()
export class EmployeeProfileService {
  private readonly logger = new Logger(EmployeeProfileService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly timelineService: EmployeeTimelineService,
    private readonly notificationsService: NotificationsService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly privacyAudit: PrivacyAuditService,
    private readonly lettersService: LettersService,
    @Optional() private readonly leaveBalanceService?: LeaveBalanceService,
  ) {}

  private async findEmployeeOrThrow(id: string, organizationId: string) {
    const employee = await this.scopedPrisma.user.findFirst({
      where: { id, organizationId },
      include: {
        department: { select: { id: true, name: true } },
        // The profile header shows the work location by name.
        workLocation: { select: { id: true, name: true, state: true } },
        reportingManager: {
          select: { id: true, name: true, employeeId: true },
        },
      },
    });
    if (!employee) throw new NotFoundException('Employee not found.');
    return employee;
  }

  private assertSelfOrHr(actor: Actor, employeeId: string) {
    if (actor.id !== employeeId && !HR_ROLES.includes(actor.role)) {
      throw new ForbiddenException('You can only manage your own profile.');
    }
  }

  // An HR/Admin employee's personal data is editable only by an Admin (or
  // by that employee themselves) — same gap, same fix, as
  // employees.service.ts's update(): assertSelfOrHr only ever checked the
  // caller's own role, never the target's, so HR could edit another HR's
  // (or an Admin's) personal data freely.
  private assertMaySetPersonalDataFor(actor: Actor, employee: User) {
    if (
      actor.id !== employee.id &&
      actor.role !== Role.ADMIN &&
      (employee.role === Role.ADMIN || employee.role === Role.HR)
    ) {
      throw new ForbiddenException(
        'Only an Admin can edit an HR or Admin employee record.',
      );
    }
  }

  // Profile completion needs every active-and-mandatory DocumentRequirement
  // to have a corresponding (non-rejected) EmployeeDocument uploaded — not
  // just the personal-data fields. Shared by updatePersonalData (a Save
  // Profile click) and refreshProfileCompletion (a document
  // upload/delete/review, which can also flip completion without the
  // employee touching the personal-data form at all).
  private async computeMandatoryDocumentsUploaded(
    id: string,
    organizationId: string,
  ): Promise<boolean> {
    const [requirements, documents] = await Promise.all([
      this.scopedPrisma.documentRequirement.findMany({
        where: { organizationId, isMandatory: true, isActive: true },
        select: { name: true, isMandatory: true, isActive: true },
      }),
      this.scopedPrisma.employeeDocument.findMany({
        where: {
          organizationId,
          employeeId: id,
          category: EmployeeDocumentCategory.DOCUMENT,
        },
        select: { docType: true, status: true },
      }),
    ]);
    return areMandatoryDocumentsUploaded(requirements, documents);
  }

  // How complete one employee's profile is, and what is missing (see profile-score.ts). The employee themselves or HR/Admin.
  async profileScore(id: string, actor: Actor, organizationId: string) {
    this.assertSelfOrHr(actor, id);
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    const [requirements, documents] = await Promise.all([
      this.scopedPrisma.documentRequirement.findMany({
        where: { organizationId, isMandatory: true, isActive: true },
        select: { name: true, isMandatory: true, isActive: true },
      }),
      this.scopedPrisma.employeeDocument.findMany({
        where: { organizationId, employeeId: id, category: EmployeeDocumentCategory.DOCUMENT },
        select: { docType: true, status: true },
      }),
    ]);
    return profileScore(
      withAccountFields(withRootGender(employee.personalData as Record<string, unknown>, employee.gender), employee),
      requirements,
      documents,
      await this.profileNeeds(employee, organizationId),
    );
  }

  // The score of every active employee who is not leaving, lowest first - so HR sees who to chase. Same visibility rule as the
  // onboarding document list: an HR/Admin colleague's row is shown to an Admin (or to themselves) only.
  async profileScores(actor: Actor, organizationId: string) {
    const [requirements, employees, payrollSettings] = await Promise.all([
      this.scopedPrisma.documentRequirement.findMany({
        where: { organizationId, isMandatory: true, isActive: true },
        select: { name: true, isMandatory: true, isActive: true },
      }),
      this.scopedPrisma.user.findMany({
        where: { organizationId, isActive: true, exitDate: null },
        select: {
          id: true, name: true, employeeId: true, role: true, gender: true, personalData: true, employeeType: true, email: true,
          contactNumber: true, profileImage: true, designation: true, departmentId: true, employeeCategory: true, workLocationId: true,
        },
      }),
      statutorySwitchesToday(this.scopedPrisma, organizationId),
    ]);
    const visible = employees.filter(
      (e) => actor.id === e.id || actor.role === Role.ADMIN || !(e.role === Role.ADMIN || e.role === Role.HR),
    );
    const documents = visible.length
      ? await this.scopedPrisma.employeeDocument.findMany({
          where: { organizationId, employeeId: { in: visible.map((e) => e.id) }, category: EmployeeDocumentCategory.DOCUMENT },
          select: { employeeId: true, docType: true, status: true },
        })
      : [];
    const byEmployee = new Map<string, { docType: string; status: string }[]>();
    for (const d of documents) {
      const list = byEmployee.get(d.employeeId) ?? [];
      list.push(d);
      byEmployee.set(d.employeeId, list);
    }
    const data = visible.map((e) => {
      const score = profileScore(
        withAccountFields(withRootGender(e.personalData as Record<string, unknown>, e.gender), e),
        requirements,
        byEmployee.get(e.id) ?? [],
        { uanRequired: uanRequiredFor({ pfEnabled: payrollSettings?.pfEnabled ?? false, employeeType: e.employeeType }), pranRequired: pranRequiredFor({ npsEnabled: payrollSettings?.npsEnabled ?? false, personalData: e.personalData }) },
      );
      return {
        employeeId: e.id,
        name: e.name,
        code: e.employeeId,
        percent: score.percent,
        payrollReady: score.payrollReady,
        missingCount: score.missing.length,
        // Just the first few, enough for a list; the profile shows them all.
        missingPreview: score.missing.slice(0, 3).map((m) => m.label),
        // Which payroll fields (PAN, bank details) are empty, so the list can name them instead of a generic "Bank / PAN".
        payrollMissing: score.missing.filter((m) => m.key === 'panNumber').map((m) => m.key),
      };
    });
    data.sort((a, b) => a.percent - b.percent || a.name.localeCompare(b.name));
    return { data };
  }

  // "Finish your profile" reminder, in the app and as a push, to the chosen employees or to everyone below 100%. Anyone reminded in the
  // last 24 hours is skipped, so pressing the button twice does not nag.
  async sendProfileReminders(employeeIds: string[] | undefined, actor: Actor, organizationId: string) {
    const { data } = await this.profileScores(actor, organizationId);
    const chosen = employeeIds ? new Set(employeeIds) : null;
    const due = data.filter((r) => r.percent < 100 && (!chosen || chosen.has(r.employeeId)));
    const title = 'Complete your profile';
    const recent = due.length
      ? await this.scopedPrisma.notification.findMany({
          where: { organizationId, title, userId: { in: due.map((r) => r.employeeId) }, createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
          select: { userId: true },
        })
      : [];
    const already = new Set(recent.map((n) => n.userId));
    const toSend = due.filter((r) => !already.has(r.employeeId));
    if (toSend.length > 0) {
      await this.notificationsService.createMany(
        toSend.map((r) => ({
          organizationId,
          userId: r.employeeId,
          title,
          message: `Your profile is ${r.percent}% complete. Still missing: ${r.missingPreview.join(', ')}${r.missingCount > r.missingPreview.length ? ` and ${r.missingCount - r.missingPreview.length} more` : ''}.`,
          category: NotificationCategory.GENERAL,
        })),
      );
    }
    return { sent: toSend.length, skipped: due.length - toSend.length };
  }

  // One row per active employee still onboarding (Onboarding / Probation / Extended Probation): how far their
  // mandatory documents are. Drives the Documents column on the Pending Onboarding list so HR sees who needs a
  // review or an upload without opening every profile. Each active mandatory requirement counts once, by the best
  // state any of the employee's documents of that type reached: APPROVED > PENDING (awaiting review) > REJECTED
  // (needs a new upload) > missing. Counts only - no file names or links. An HR/Admin employee's row is left out
  // for anyone but an Admin (or themselves), the same rule as their Documents tab (assertMayAccessDocumentsFor).
  async onboardingDocumentProgress(actor: Actor, organizationId: string) {
    const [requirements, employees] = await Promise.all([
      this.scopedPrisma.documentRequirement.findMany({
        where: { organizationId, isMandatory: true, isActive: true },
        select: { name: true },
      }),
      this.scopedPrisma.user.findMany({
        where: {
          organizationId,
          isActive: true,
          employmentStatus: {
            in: ['ONBOARDING', 'PROBATION', 'EXTENDED_PROBATION'],
          },
        },
        select: { id: true, role: true },
      }),
    ]);
    const visible = employees.filter(
      (e) =>
        actor.id === e.id ||
        actor.role === Role.ADMIN ||
        !(e.role === Role.ADMIN || e.role === Role.HR),
    );
    const documents = visible.length
      ? await this.scopedPrisma.employeeDocument.findMany({
          where: {
            organizationId,
            employeeId: { in: visible.map((e) => e.id) },
            category: EmployeeDocumentCategory.DOCUMENT,
          },
          select: { employeeId: true, docType: true, status: true },
        })
      : [];
    const byEmployee = new Map<string, { docType: string; status: string }[]>();
    for (const d of documents) {
      const list = byEmployee.get(d.employeeId) ?? [];
      list.push(d);
      byEmployee.set(d.employeeId, list);
    }
    const data = visible.map((e) => {
      const docs = byEmployee.get(e.id) ?? [];
      let approved = 0;
      let pending = 0;
      let rejected = 0;
      let missing = 0;
      for (const r of requirements) {
        const statuses = docs
          .filter((d) => d.docType === r.name)
          .map((d) => d.status);
        if (statuses.includes('APPROVED')) approved += 1;
        else if (statuses.includes('PENDING')) pending += 1;
        else if (statuses.includes('REJECTED')) rejected += 1;
        else missing += 1;
      }
      return {
        employeeId: e.id,
        required: requirements.length,
        approved,
        pending,
        rejected,
        missing,
      };
    });
    return { data };
  }

  // Re-derives personalData.profileCompleted from the employee's *current*
  // documents, without changing any other personalData field — called after
  // a document is added/removed/reviewed, since those can flip completion
  // on their own now (uploading the last missing mandatory document
  // completes the profile even without a subsequent Save Profile click; a
  // document getting rejected, or a required upload being deleted, can
  // un-complete it the same way).
  // Whether this person's profile asks for a UAN: PF is on for the company and their employee category is covered.
  private async uanRequired(
    employee: { employeeType: string | null },
    organizationId: string,
  ): Promise<boolean> {
    return (await this.profileNeeds(employee, organizationId)).uanRequired;
  }

  // What the profile must contain for this person because of the company's statutory switches: a UAN where PF applies, the Aadhaar number where PF or ESI applies.
  private async profileNeeds(
    employee: { employeeType: string | null; personalData?: unknown },
    organizationId: string,
  ): Promise<{ uanRequired: boolean; aadhaarRequired: boolean; pranRequired: boolean }> {
    // What is switched on today (a version switched off in Statutory Compliance counts as off).
    const settings = await statutorySwitchesToday(this.scopedPrisma, organizationId);
    return {
      pranRequired: pranRequiredFor({ npsEnabled: settings?.npsEnabled ?? false, personalData: employee.personalData }),
      uanRequired: uanRequiredFor({ pfEnabled: settings?.pfEnabled ?? false, employeeType: employee.employeeType }),
      aadhaarRequired: aadhaarRequiredFor({ pfEnabled: settings?.pfEnabled ?? false, esiEnabled: settings?.esiEnabled ?? false, employeeType: employee.employeeType }),
    };
  }

  private async refreshProfileCompletion(id: string, organizationId: string) {
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    const mandatoryDocumentsUploaded =
      await this.computeMandatoryDocumentsUploaded(id, organizationId);
    const merged = mergePersonalData(
      withRootGender(employee.personalData as Record<string, unknown>, employee.gender),
      {},
      mandatoryDocumentsUploaded,
      { ...(await this.profileNeeds(employee, organizationId)), hasContactNumber: !!employee.contactNumber, hasProfilePhoto: !!employee.profileImage },
    );
    const current = employee.personalData as Record<string, unknown>;
    if (merged.profileCompleted === current.profileCompleted) return;
    await this.scopedPrisma.user.updateMany({
      where: { id, organizationId },
      data: { personalData: merged as Prisma.InputJsonValue },
    });
  }

  // The full PAN / Aadhaar / UAN / bank account number, which every other response masks: for the eye button on a
  // profile. The person themself, or HR/Admin. Every reveal is written to the privacy audit trail (field names only).
  async revealSensitive(id: string, actor: Actor, organizationId: string) {
    this.assertSelfOrHr(actor, id);
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    const pd = (employee.personalData ?? {}) as Record<string, unknown>;
    const out = {} as Record<RevealableKey, string>;
    for (const key of REVEALABLE_KEYS) {
      const value = pd[key];
      out[key] = typeof value === 'string' ? value : '';
    }
    auditSensitive(
      this.privacyAudit,
      { id: actor.id, role: actor.role, organizationId },
      {
        action: 'SENSITIVE_IDENTIFIERS_REVEALED',
        category: 'PERSONAL_DATA',
        targetUserId: id,
        entity: 'User',
        entityId: id,
        meta: { fields: REVEALABLE_KEYS.filter((k) => out[k] !== '') },
      },
    );
    return out;
  }

  async updatePersonalData(
    id: string,
    dto: UpdatePersonalDataDto,
    actor: Actor,
    organizationId: string,
  ) {
    this.assertSelfOrHr(actor, id);
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    this.assertMaySetPersonalDataFor(actor, employee);
    const mandatoryDocumentsUploaded =
      await this.computeMandatoryDocumentsUploaded(id, organizationId);
    const before = employee.personalData as Record<string, unknown>;
    // personalEmail is the address exit documents and credential resends
    // go to — HR/Admin only, even when the caller is editing their own
    // profile (assertSelfOrHr/assertMaySetPersonalDataFor above only gate
    // whose record can be touched, not which fields on it). Frontend
    // disables the input for everyone else; this is the actual boundary.
    const patch = { ...dto.personalData };
    // The form was given these numbers masked; sent back unchanged, they keep the stored value.
    for (const key of REVEALABLE_KEYS) {
      if (isMaskedEcho(patch[key], before[key])) delete patch[key];
    }
    // PAN is required (TDS); once given it can be corrected but not removed.
    if (
      typeof patch.panNumber === 'string' &&
      patch.panNumber.trim() === '' &&
      typeof before.panNumber === 'string' &&
      before.panNumber.trim() !== ''
    ) {
      throw new BadRequestException(
        'PAN is required and cannot be removed. Enter the correct PAN instead.',
      );
    }
    if (!HR_ROLES.includes(actor.role)) {
      delete patch.personalEmail;
      // The company, not the employee, decides what an employee's CTC is.
      delete patch.currentCTC;
      // Changes the ESI wage ceiling, so HR sets it, not the employee.
      delete patch.hasDisability;
      // NPS enrolment and the contribution rate change what is deducted from pay, so HR sets them.
      delete patch.npsEnrolled;
      delete patch.npsEmployeeRate;
    }
    assertPersonalDataShape(patch, before);
    assertValidIdentifiers(patch);
    assertValidDates(patch, await orgToday(this.scopedPrisma, organizationId));
    // One PAN / UAN / Aadhaar / ESIC / PF / bank account / passport number belongs to one person. Compared after
    // decryption (the values are encrypted at rest, so SQL cannot do it) within this organisation only, ignoring
    // spaces, dashes, slashes and letter case.
    const UNIQUE_IDENTIFIERS = [
      ['panNumber', 'PAN'],
      ['uanNumber', 'UAN'],
      ['aadharNumber', 'Aadhaar number'],
      ['esicNumber', 'ESIC number'],
      ['pfNumber', 'PF number'],
      ['bankAccountNo', 'bank account number'],
      ['passportNumber', 'passport number'],
    ] as const;
    const canonical = (v: unknown) =>
      typeof v === 'string' ? v.replace(/[\s\-/]/g, '').toUpperCase() : '';
    const keysInPatch = UNIQUE_IDENTIFIERS.filter(
      ([key]) => canonical(patch[key]) !== '',
    );
    if (keysInPatch.length > 0) {
      const others = await this.scopedPrisma.user.findMany({
        where: { organizationId, id: { not: id } },
        select: { personalData: true },
      });
      for (const [key, label] of keysInPatch) {
        const wanted = canonical(patch[key]);
        const clash = others.some(
          (o) =>
            canonical(
              (o.personalData as Record<string, unknown> | null)?.[key],
            ) === wanted,
        );
        if (clash) {
          throw new BadRequestException(
            `This ${label} is already recorded for another employee.`,
          );
        }
      }
    }
    const merged = mergePersonalData(before, patch, mandatoryDocumentsUploaded, {
      ...(await this.profileNeeds(employee, organizationId)),
      hasContactNumber: !!employee.contactNumber,
      hasProfilePhoto: !!employee.profileImage,
    });
    // Only when this save touches a family or emergency number: an unrelated save (a cancelled cheque, an address)
    // must not be refused over numbers stored earlier.
    if (CONTACT_NUMBER_KEYS.some((k) => k in patch)) {
      assertContactNumbersDistinct(merged, employee.contactNumber);
    }

    await this.scopedPrisma.user.updateMany({
      where: { id, organizationId },
      data: { personalData: merged as Prisma.InputJsonValue },
    });

    // HR/Admin may fill in or correct bank details and government IDs on an employee's record (the employee can
    // still enter them on My Profile). A change made on someone else's record leaves a trace - which identifiers
    // changed, never their values - so a correction is never silent.
    if (actor.id !== id) {
      const IDENTIFIER_KEYS = [
        'panNumber',
        'aadharNumber',
        'uanNumber',
        'pfNumber',
        'esicNumber',
        'passportNumber',
      ] as const;
      const changedIdentifiers = IDENTIFIER_KEYS.filter(
        (key) =>
          String(before[key] ?? '').trim() !== String(merged[key] ?? '').trim(),
      );
      if (changedIdentifiers.length > 0) {
        await this.auditLogService.log({
          actorId: actor.id,
          action: 'STATUTORY_IDENTIFIERS_UPDATED',
          module: 'EMPLOYEE',
          organizationId,
          targetId: id,
          details: { fields: changedIdentifiers, byRole: actor.role },
        });
      }
    }

    // HR/Admin changing an employee's address: leave a trace (who, when - not the address itself) and tell the
    // employee, so a correction made on their behalf is never silent.
    const addressBefore = String(before.currentAddress ?? '').trim();
    const addressAfter = String(merged.currentAddress ?? '').trim();
    if (actor.id !== id && addressBefore !== addressAfter) {
      await this.auditLogService.log({
        actorId: actor.id,
        action: 'EMPLOYEE_ADDRESS_UPDATED',
        module: 'EMPLOYEE',
        organizationId,
        targetId: id,
        details: { hadAddress: addressBefore !== '', byRole: actor.role },
      });
      await this.notificationsService
        .create({
          organizationId,
          userId: id,
          title: 'Address Updated',
          message:
            'Your address on file was updated by HR. Please review it in your profile and tell HR if anything is wrong.',
          category: NotificationCategory.GENERAL,
        })
        .catch(() => undefined);
    }

    // Replacing the cancelled cheque: the superseded file is removed from storage (it used to be left behind forever),
    // and a replacement made on someone else's record leaves a trace (who, when - never the file itself).
    const chequeBefore = String(before.cancelledChequeUrl ?? '');
    const chequeAfter = String(merged.cancelledChequeUrl ?? '');
    if (chequeBefore !== chequeAfter) {
      if (
        chequeBefore &&
        !/^https?:\/\//i.test(chequeBefore) &&
        isKeyAllowedForOrg(organizationId, chequeBefore)
      ) {
        deleteStoredFile(chequeBefore);
      }
      if (actor.id !== id) {
        await this.auditLogService.log({
          actorId: actor.id,
          action: 'CANCELLED_CHEQUE_REPLACED',
          module: 'EMPLOYEE',
          organizationId,
          targetId: id,
          details: { hadCheque: chequeBefore !== '', byRole: actor.role },
        });
      }
    }

    // bankAccountNo/bankIFSC drive where Payroll actually sends this
    // employee's salary (see reports/payroll-reports.service.ts's bank
    // transfer file) — unlike every other write path in this codebase
    // (leaves, loans, tax declarations, ...), this endpoint had no audit
    // trail at all, so a changed account number left zero record of when
    // or by whom. BANK_DETAILS_UPDATED already existed as a registered
    // timeline event (employee-timeline/timeline-events.ts) but nothing
    // ever fired it. Values are masked to their last 4 characters — this
    // is a change record, not a place to persist the full account number
    // a second time.
    if (
      maskTail(before.bankAccountNo) !== maskTail(merged.bankAccountNo) ||
      maskTail(before.bankIFSC) !== maskTail(merged.bankIFSC)
    ) {
      const details = {
        bankAccountNo: {
          from: maskTail(before.bankAccountNo),
          to: maskTail(merged.bankAccountNo),
        },
        bankIFSC: {
          from: maskTail(before.bankIFSC),
          to: maskTail(merged.bankIFSC),
        },
      };
      await this.auditLogService.log({
        actorId: actor.id,
        action: 'BANK_DETAILS_UPDATED',
        module: 'EMPLOYEE',
        organizationId,
        targetId: id,
        details,
      });
      await this.timelineService.logEvent({
        organizationId,
        employeeId: id,
        eventKey: 'BANK_DETAILS_UPDATED',
        performedById: actor.id,
        metadata: details,
      });
    }

    // Details payroll reads (disability for the ESI ceiling, NPS enrolment and rate, PAN for TDS) changed: their open
    // payroll runs must be recalculated.
    const payrollKeys = ['hasDisability', 'npsEnrolled', 'npsEmployeeRate', 'panNumber'];
    const changedKeys = Object.keys(((dto as unknown as { personalData?: Record<string, unknown> }).personalData ?? dto));
    if (changedKeys.some((k) => payrollKeys.includes(k))) await markOpenPayrollStale(this.scopedPrisma, organizationId, { employeeId: id }).catch(() => 0);
    return toSafe(await this.findEmployeeOrThrow(id, organizationId));
  }

  // HR/Admin-only — everything, including personalData/bank details/
  // documents/assets, unlike findOne() which strips the password only.
  async getFullProfile(id: string, actor: Actor, organizationId: string) {
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    // MANAGER may view a full profile too (controller's @Roles), but only
    // for someone in their own department — same "own team only" scope
    // MANAGER already gets everywhere else (attendance, leave review, etc).
    if (
      actor.role !== Role.ADMIN &&
      actor.role !== Role.EMPLOYEE &&
      actor.id !== id &&
      !(await inReviewerScope(this.scopedPrisma, actor, organizationId, employee.id))
    ) {
      throw new ForbiddenException(
        'You can only view profiles of employees in your own department.',
      );
    }
    // The full profile itself stays viewable by any ADMIN/HR (the
    // controller's @Roles already gates that) — only the Documents section
    // within it follows the stricter tier (see assertMayAccessDocumentsFor):
    // an HR viewer looking at an HR/Admin peer's profile just sees no
    // documents, rather than the whole profile 403ing.
    const canSeeDocuments = (() => {
      try {
        this.assertMayAccessDocumentsFor(actor, employee);
        return true;
      } catch {
        return false;
      }
    })();
    const [documents, assets] = await Promise.all([
      canSeeDocuments
        ? this.scopedPrisma.employeeDocument.findMany({
            // Only the Documents tab's rows — an uploaded Letter (category
            // LETTER) is fetched separately by the Letters tab via
            // GET /employees/:id/documents?category=LETTER, so it doesn't
            // show up twice.
            where: {
              organizationId,
              employeeId: id,
              category: EmployeeDocumentCategory.DOCUMENT,
            },
            orderBy: { uploadedAt: 'desc' },
          })
        : Promise.resolve([]),
      this.scopedPrisma.employeeAsset.findMany({
        where: { organizationId, employeeId: id, isActive: true },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    if (actor.id !== id) {
      const caller = {
        id: actor.id,
        role: actor.role,
        organizationId,
      };
      auditSensitive(this.privacyAudit, caller, {
        action: 'PERSONAL_DATA_VIEWED',
        category: 'PERSONAL_DATA',
        targetUserId: id,
        entity: 'User',
        entityId: id,
      });
      if (documents.length) {
        auditSensitive(this.privacyAudit, caller, {
          action: 'DOCUMENT_VIEWED',
          category: 'DOCUMENT',
          targetUserId: id,
          entity: 'EmployeeDocument',
          meta: {
            documentIds: (documents as EmployeeDocument[]).map((d) => d.id),
            count: documents.length,
          },
        });
      }
    }
    const safe = toSafe(employee) as Record<string, unknown>;
    // The company's own extra profile fields are for HR/Admin and the employee themself, not a department manager.
    const managerView = actor.role === Role.MANAGER && actor.id !== id;
    if (managerView) {
      delete safe.customFields;
      if (safe.personalData) safe.personalData = withoutPrivateRecords(safe.personalData as Record<string, unknown>);
    }
    return {
      ...(safe as ReturnType<typeof toSafe>),
      documents: managerView ? [] : documents.map(withSignedFileUrl),
      assets: managerView ? [] : assets,
      // The profile form marks UAN required when PF applies to this person.
      ...(await this.profileNeeds(employee, organizationId)),
    };
  }

  async getRoleHistory(id: string, organizationId: string) {
    await this.findEmployeeOrThrow(id, organizationId);
    return this.scopedPrisma.employeeRoleHistory.findMany({
      where: { organizationId, employeeId: id },
      orderBy: { changedAt: 'desc' },
    });
  }

  // Transfer / promotion / manager-change history written by EmployeesService.update().
  async getMovements(id: string, organizationId: string) {
    await this.findEmployeeOrThrow(id, organizationId);
    return this.scopedPrisma.employeeMovement.findMany({
      where: { organizationId, employeeId: id },
      orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }],
    });
  }

  async getEmploymentStatusHistory(id: string, organizationId: string) {
    await this.findEmployeeOrThrow(id, organizationId);
    return this.scopedPrisma.employmentStatusHistory.findMany({
      where: { organizationId, employeeId: id },
      include: { changedBy: { select: { id: true, name: true } } },
      orderBy: { changedAt: 'desc' },
    });
  }

  // Org-wide variant of getRoleHistory — backs the standalone Employee
  // History screen (Employees > Employee History), which browses every
  // employee's role/designation/department changes in one place rather
  // than one profile at a time.
  async listAllRoleHistory(organizationId: string) {
    const rows = await this.scopedPrisma.employeeRoleHistory.findMany({
      where: { organizationId },
      include: {
        employee: {
          select: {
            id: true,
            name: true,
            employeeId: true,
            role: true,
            profileImage: true,
            department: { select: { name: true } },
          },
        },
        changedBy: { select: { id: true, name: true } },
      },
      orderBy: { changedAt: 'desc' },
      take: 500,
    });
    if (rows.length === 0) return [];

    // Department ids in the history are shown as names.
    const departmentIds = [
      ...new Set(
        rows.flatMap((r) => [r.previousDepartmentId, r.newDepartmentId]),
      ),
    ].filter((id): id is string => !!id);
    const departments = departmentIds.length
      ? await this.scopedPrisma.department.findMany({
          where: { organizationId, id: { in: departmentIds } },
          select: { id: true, name: true },
        })
      : [];
    const departmentName = new Map(departments.map((d) => [d.id, d.name]));

    // The effective date, reason and whether it was a promotion live on the movement recorded by the same save
    // (same employee, same person, moments apart).
    const movements = await this.scopedPrisma.employeeMovement.findMany({
      where: {
        organizationId,
        employeeId: { in: [...new Set(rows.map((r) => r.employeeId))] },
      },
      select: {
        employeeId: true,
        changedById: true,
        type: true,
        effectiveDate: true,
        reason: true,
        createdAt: true,
      },
    });
    const SAME_SAVE_MS = 15_000;
    return rows.map((r) => {
      const movement = movements
        .filter(
          (m) =>
            m.employeeId === r.employeeId &&
            m.changedById === r.changedById &&
            Math.abs(m.createdAt.getTime() - r.changedAt.getTime()) <=
              SAME_SAVE_MS,
        )
        .sort(
          (a, b) =>
            Math.abs(a.createdAt.getTime() - r.changedAt.getTime()) -
            Math.abs(b.createdAt.getTime() - r.changedAt.getTime()),
        );
      const promotion = movement.find((m) => m.type === 'PROMOTION');
      const picked = promotion ?? movement[0];
      return {
        ...r,
        previousDepartmentName: r.previousDepartmentId
          ? (departmentName.get(r.previousDepartmentId) ?? null)
          : null,
        newDepartmentName: r.newDepartmentId
          ? (departmentName.get(r.newDepartmentId) ?? null)
          : null,
        effectiveDate: picked?.effectiveDate ?? null,
        reason: picked?.reason ?? null,
        isPromotion: !!promotion,
      };
    });
  }

  async probationDecision(
    id: string,
    dto: ProbationDecisionDto,
    actor: Actor,
    organizationId: string,
  ) {
    // Same rule as changing the status from the edit form: HR does not decide their own probation.
    if (actor.id === id && actor.role === Role.HR) {
      throw new ForbiddenException(
        'You cannot decide your own probation. An Admin or another HR user must do it.',
      );
    }
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    if (!employee.isActive) {
      throw new BadRequestException(
        'This employee is deactivated — reactivate them first before changing their probation status.',
      );
    }
    if (EXIT_STATUSES.includes(employee.employmentStatus)) {
      throw new BadRequestException(
        'This employee has exited the organization — probation cannot be changed.',
      );
    }
    if (
      employee.employmentStatus !== 'ONBOARDING' &&
      employee.employmentStatus !== 'PROBATION' &&
      employee.employmentStatus !== 'EXTENDED_PROBATION'
    ) {
      throw new BadRequestException(
        'This employee is not on probation — there is nothing to decide.',
      );
    }
    if (employee.exitDate) {
      throw new BadRequestException(
        'This employee is leaving (their last working day is set), so their probation cannot be decided. Cancel the exit first if they are staying.',
      );
    }
    if (dto.decision === 'extended' && !dto.newProbationEndDate) {
      throw new BadRequestException(
        'newProbationEndDate is required when extending probation.',
      );
    }
    // An extension has to move the end date forward (and stay within two years of joining); a confirmation may
    // carry the date it takes effect, which cannot precede joining or be in the future.
    const joined = employee.joiningDate.toISOString().slice(0, 10);
    if (dto.decision === 'extended') {
      const newEnd = dto.newProbationEndDate as string;
      if (employee.probationEndDate && newEnd <= employee.probationEndDate) {
        throw new BadRequestException(
          `The new probation end date must be after the current one (${dmyText(employee.probationEndDate)}).`,
        );
      }
      if (newEnd <= joined) {
        throw new BadRequestException(
          'The probation end date must be after the joining date.',
        );
      }
      const limit = new Date(`${joined}T00:00:00.000Z`);
      limit.setUTCFullYear(limit.getUTCFullYear() + 2);
      if (newEnd > limit.toISOString().slice(0, 10)) {
        throw new BadRequestException(
          'Probation cannot be extended beyond two years from joining.',
        );
      }
    }
    if (dto.decision === 'confirmed' && dto.effectiveDate) {
      const today = todayInOrgTz(
        (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }))?.timezone ?? 'Asia/Kolkata',
      );
      if (dto.effectiveDate < joined || dto.effectiveDate > today) {
        throw new BadRequestException(
          'The confirmation date must be between the joining date and today.',
        );
      }
    }
    const newStatus: EmploymentStatus =
      dto.decision === 'confirmed' ? 'CONFIRMED' : 'EXTENDED_PROBATION';

    await this.scopedPrisma.$transaction([
      this.scopedPrisma.user.updateMany({
        where: { id, organizationId },
        data: {
          employmentStatus: newStatus,
          probationStatus:
            dto.decision === 'confirmed' ? 'CONFIRMED' : 'EXTENDED',
          // Confirmed means Permanent: a probation-type employee is moved to the Permanent type, so leave types set for it apply.
          ...(dto.decision === 'confirmed' && employee.employeeType === 'probation' ? { employeeType: 'permanent' } : {}),
          // The date it counts from: the effective date the approver gave, else today in the organisation's time zone.
          ...(dto.decision === 'confirmed'
            ? {
                confirmationDate:
                  dto.effectiveDate ??
                  todayInOrgTz(
                    (await this.scopedPrisma.organization.findFirst({ where: { id: organizationId }, select: { timezone: true } }))?.timezone ?? 'Asia/Kolkata',
                  ),
              }
            : {}),
          probationEndDate:
            dto.decision === 'extended'
              ? dto.newProbationEndDate
              : employee.probationEndDate,
        },
      }),
      this.scopedPrisma.employmentStatusHistory.create({
        data: {
          organizationId,
          employeeId: id,
          previousStatus: employee.employmentStatus,
          newStatus,
          note:
            (dto.effectiveDate ? `Effective ${dmyText(dto.effectiveDate)}. ` : '') +
            (dto.decision === 'confirmed' && employee.employeeType === 'probation' ? 'Employee category changed from probation to permanent. ' : '') +
            (dto.note ?? ''),
          changedById: actor.id,
        },
      }),
    ]);

    // Confirmed (and moved to Permanent) or extended: leave types credited only after confirmation, or set for a
    // category, now apply or stop applying - this year's balances follow their rules.
    if (this.leaveBalanceService) {
      try {
        await this.leaveBalanceService.recheckEmployeeEligibility(id, organizationId);
      } catch (err) {
        this.logger.warn(`Leave eligibility recheck for ${id} failed: ${(err as Error).message}`);
      }
    }

    await this.timelineService.logEvent({
      organizationId,
      employeeId: id,
      eventKey:
        dto.decision === 'confirmed'
          ? 'EMPLOYMENT_CONFIRMED'
          : 'PROBATION_EXTENDED',
      performedById: actor.id,
      description: dto.note ?? '',
      ...(dto.effectiveDate
        ? { metadata: { effectiveDate: dto.effectiveDate } }
        : {}),
    });

    // A short notice of the outcome to the employee (the letter below carries the formal wording). Best-effort.
    const decisionDate =
      dto.decision === 'confirmed'
        ? (dto.effectiveDate ?? (await orgToday(this.scopedPrisma, organizationId)))
        : (dto.newProbationEndDate as string);
    void sendOccasionEmail(this.emailService, this.emailTemplatesService, {
      organizationId,
      to: employee.email,
      occasionKey: 'PROBATION_DECISION',
      notificationPreferences: employee.notificationPreferences,
      variables: {
        employeeName: employee.name,
        outcome: dto.decision === 'confirmed' ? 'Confirmed' : 'Extended',
        dateLabel: dto.decision === 'confirmed' ? 'Confirmed on' : 'New probation end date',
        decisionDate: dmyText(decisionDate),
        note: dto.note ?? '',
      },
    });

    // The outcome letter (confirmation letter, or the extension notice). sendLetter true/false is HR's choice for this decision;
    // left out, the company's Off / Review / Send setting decides. Quiet on failure - the decision stands; `letterSent` tells
    // the caller what happened (null when nothing was to be emailed).
    const letterKey = dto.decision === 'confirmed' ? 'confirmationLetter' : 'probationExtensionLetter';
    const letterSent =
      dto.sendLetter === undefined
        ? await handleEventLetter(
            { letters: this.lettersService, logger: this.logger, prisma: this.scopedPrisma },
            { employeeId: id, key: letterKey, actorId: actor.id, organizationId },
          )
        : dto.sendLetter
          ? await sendLetterQuietly(this.lettersService, this.logger, id, letterKey, actor, organizationId)
          : null;

    return {
      ...toSafe(await this.findEmployeeOrThrow(id, organizationId)),
      letterSent: letterSent === 'portal' ? null : letterSent,
      letterInPortal: letterSent === 'portal',
    };
  }

  // -- Documents --

  async listDocuments(
    id: string,
    actor: Actor,
    organizationId: string,
    category?: EmployeeDocumentCategory,
  ) {
    this.assertSelfOrHr(actor, id);
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    this.assertMayAccessDocumentsFor(actor, employee);
    const docs = await this.scopedPrisma.employeeDocument.findMany({
      where: {
        organizationId,
        employeeId: id,
        ...(category && { category }),
        // Looking at one's own record: an uploaded letter HR has switched off ("Visible to employee") is not listed.
        ...(actor.id === id && {
          OR: [
            { category: { not: EmployeeDocumentCategory.LETTER } },
            { visibleToEmployee: true },
          ],
        }),
      },
      orderBy: { uploadedAt: 'desc' },
    });
    // Signed links are minted here, so this is the "document accessed" moment (self-access is logged too).
    if (docs.length) {
      auditSensitive(
        this.privacyAudit,
        { id: actor.id, role: actor.role, organizationId },
        {
          action: 'DOCUMENT_VIEWED',
          category: 'DOCUMENT',
          targetUserId: id,
          entity: 'EmployeeDocument',
          meta: { documentIds: docs.map((d) => d.id), count: docs.length },
        },
      );
    }
    return docs.map(withSignedFileUrl);
  }

  async addDocument(
    id: string,
    dto: CreateEmployeeDocumentDto,
    actor: Actor,
    organizationId: string,
  ) {
    this.assertSelfOrHr(actor, id);
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    // One tier up only: HR cannot upload into an HR or Admin colleague's file (an Admin's uploads are auto-approved, so
    // that would let HR approve paperwork with nobody above to check it).
    this.assertMayAccessDocumentsFor(actor, employee);
    // Approval tier follows the document owner's role, not who physically
    // clicked upload (an HR/Admin can upload on an employee's behalf):
    // Founder/Admin documents need no review at all — there's no one above
    // an Admin in this hierarchy to approve them — so they're stamped
    // approved immediately instead of sitting PENDING forever. HR and
    // Employee documents still go through the normal review flow (see
    // assertMayAccessDocumentsFor).
    // fileUrl is a client-supplied storage key that gets signed later: it must stay inside this organization.
    if (!isKeyAllowedForOrg(organizationId, dto.fileUrl)) {
      throw new BadRequestException('Invalid file reference.');
    }
    const isFounderDoc = employee.role === Role.ADMIN;
    const category = dto.category ?? EmployeeDocumentCategory.DOCUMENT;
    // Duplicate-submission guard (same idea as ReimbursementsService.create):
    // a double-click / retried request re-posting the SAME stored file for
    // the same docType used to create two independent rows. Matching is on
    // what makes two submissions "the same document" (employee, docType,
    // storage key), excluding REJECTED so a rejected upload can still be
    // resubmitted. Unlike the reimbursement guard, the check-then-insert is
    // serialized with a transaction-scoped advisory lock on that key (same
    // mechanism PrivacyAuditService uses), so truly concurrent duplicates
    // can't both slip through.
    const doc = await this.scopedPrisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`employee-doc:${organizationId}:${id}:${dto.docType}:${dto.fileUrl}`}))`;
      const duplicate = await tx.employeeDocument.findFirst({
        where: {
          organizationId,
          employeeId: id,
          docType: dto.docType,
          fileUrl: dto.fileUrl,
          status: { not: EmployeeDocumentStatus.REJECTED },
        },
        select: { id: true },
      });
      if (duplicate) {
        throw new ConflictException(
          'This file has already been uploaded for this document type.',
        );
      }
      return tx.employeeDocument.create({
        data: {
          organizationId,
          employeeId: id,
          docType: dto.docType,
          fileName: dto.fileName,
          fileUrl: dto.fileUrl,
          category,
          ...(isFounderDoc && {
            status: EmployeeDocumentStatus.APPROVED,
            reviewedById: actor.id,
            reviewedAt: new Date(),
          }),
        },
      });
    });
    // Mandatory-doc completion tracking only concerns the Documents tab's
    // DocumentRequirement list — a manually-uploaded Letter never matches
    // one, so skip the (harmless but pointless) recompute for those.
    if (category === EmployeeDocumentCategory.DOCUMENT) {
      await this.refreshProfileCompletion(id, organizationId);
      // Tell the people who review it, so a document does not wait unseen (an Admin's own are approved on upload: nobody to tell).
      if (!isFounderDoc) await this.notifyReviewersOfUpload(employee, doc.docType, organizationId);
    }
    return withSignedFileUrl(doc);
  }

  // Active Admins (and HR, unless the owner is an HR user, whose documents only an Admin reviews) get an in-app notice that a document is
  // waiting. One notice per reviewer per person per hour, so several uploads in a row do not pile up. Best-effort: it never fails the upload.
  private async notifyReviewersOfUpload(owner: { id: string; name: string; role: Role }, docType: string, organizationId: string) {
    try {
      const reviewers = await this.scopedPrisma.user.findMany({
        where: {
          organizationId,
          isActive: true,
          id: { not: owner.id },
          role: { in: owner.role === Role.HR ? [Role.ADMIN] : [Role.ADMIN, Role.HR] },
        },
        select: { id: true },
      });
      if (reviewers.length === 0) return;
      const title = `Documents to review: ${owner.name}`;
      const recent = await this.scopedPrisma.notification.findMany({
        where: { organizationId, title, userId: { in: reviewers.map((r) => r.id) }, createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } },
        select: { userId: true },
      });
      const already = new Set(recent.map((n) => n.userId));
      await this.notificationsService.createMany(
        reviewers
          .filter((r) => !already.has(r.id))
          .map((r) => ({
            organizationId,
            userId: r.id,
            title,
            message: `${owner.name} uploaded ${docType} and it is waiting for your review. Open their profile > Documents.`,
            category: NotificationCategory.GENERAL,
            // Opening the notice goes straight to that person's Documents tab.
            link: `/employee-profile?id=${encodeURIComponent(owner.id)}&tab=documents`,
          })),
      );
    } catch (err) {
      this.logger.warn(`Reviewer notice for ${owner.id} failed: ${(err as Error).message}`);
    }
  }

  // The "Visible to employee" tick on an uploaded letter. HR/Admin only (route-guarded); letters only, since a
  // personal document the employee uploaded themselves has no such switch.
  async setDocumentVisibility(
    id: string,
    docId: string,
    dto: SetDocumentVisibilityDto,
    actor: Actor,
    organizationId: string,
  ) {
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    this.assertMayAccessDocumentsFor(actor, employee);
    const doc = await this.scopedPrisma.employeeDocument.findFirst({
      where: { id: docId, employeeId: id, organizationId },
    });
    if (!doc) throw new NotFoundException('Document not found.');
    if (doc.category !== EmployeeDocumentCategory.LETTER) {
      throw new BadRequestException(
        'Only an uploaded letter can be hidden from the employee.',
      );
    }
    await this.scopedPrisma.employeeDocument.updateMany({
      where: { id: docId, organizationId },
      data: { visibleToEmployee: dto.visibleToEmployee },
    });
    const updated = await this.scopedPrisma.employeeDocument.findFirstOrThrow({
      where: { id: docId, organizationId },
    });
    return withSignedFileUrl(updated);
  }

  async removeDocument(
    id: string,
    docId: string,
    actor: Actor,
    organizationId: string,
  ) {
    this.assertSelfOrHr(actor, id);
    this.assertMayAccessDocumentsFor(
      actor,
      await this.findEmployeeOrThrow(id, organizationId),
    );
    const doc = await this.scopedPrisma.employeeDocument.findFirst({
      where: { id: docId, employeeId: id, organizationId },
    });
    if (!doc) throw new NotFoundException('Document not found.');
    // Once HR has reviewed and approved a document (KYC paperwork like a
    // PAN/Aadhaar card, or a signed offer/appointment letter), the
    // employee who uploaded it can no longer silently remove it — there
    // was previously nothing stopping self-service deletion of an
    // already-approved compliance document with zero record of it ever
    // having existed. HR/Admin can still delete an approved document
    // (e.g. to fix a mis-filed upload); only a plain self-service delete
    // of one's own already-approved document is blocked.
    // HR does not remove their own approved document either (another HR user or an Admin does); an Admin, with nobody
    // above them, may.
    if (
      doc.status === EmployeeDocumentStatus.APPROVED &&
      (actor.id === id
        ? actor.role !== Role.ADMIN
        : !HR_ROLES.includes(actor.role))
    ) {
      throw new ForbiddenException(
        'This document has already been approved and can no longer be removed. Contact HR if it needs to be replaced.',
      );
    }
    await this.scopedPrisma.employeeDocument.deleteMany({
      where: { id: docId, organizationId },
    });
    // Only remove the file if it's one we actually stored (a relative
    // storage key), never an external URL.
    if (doc.fileUrl && !/^https?:\/\//i.test(doc.fileUrl)) {
      deleteStoredFile(doc.fileUrl);
    }
    await this.refreshProfileCompletion(id, organizationId);
    auditSensitive(
      this.privacyAudit,
      { id: actor.id, role: actor.role, organizationId },
      {
        action: 'DOCUMENT_DELETED',
        category: 'DOCUMENT',
        targetUserId: id,
        entity: 'EmployeeDocument',
        entityId: docId,
      },
    );
    return { success: true };
  }

  // One tier up the hierarchy views/reviews the one below — an HR/Admin
  // employee's documents are only visible to an Admin (or the employee
  // themselves); another HR can't view or approve a peer's documents. A
  // Founder/Admin's own documents are auto-approved on upload (see
  // addDocument) and never sit PENDING for anyone to review in practice.
  // An Employee/Manager's documents keep the existing ADMIN-or-HR access
  // the controller's @Roles (review) / assertSelfOrHr (list) already gate.
  private assertMayAccessDocumentsFor(actor: Actor, employee: User) {
    if (actor.id === employee.id) return;
    if (
      (employee.role === Role.ADMIN || employee.role === Role.HR) &&
      actor.role !== Role.ADMIN
    ) {
      throw new ForbiddenException(
        'Only an Admin can view or review an HR or Admin employee’s documents.',
      );
    }
  }

  async reviewDocument(
    id: string,
    docId: string,
    dto: ReviewEmployeeDocumentDto,
    actor: Actor,
    organizationId: string,
  ) {
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    this.assertMayAccessDocumentsFor(actor, employee);
    // assertMayAccessDocumentsFor deliberately lets an employee through for
    // *viewing*/uploading their own documents — but reviewing (approving/
    // rejecting) your own upload is self-approval, blocked here the same
    // way as every other review action. ADMIN is exempt, though moot in
    // practice: an ADMIN's own documents are auto-approved on upload (see
    // addDocument) and never sit PENDING for this to fire on.
    assertNotSelfApproval(actor, id);
    const doc = await this.scopedPrisma.employeeDocument.findFirst({
      where: { id: docId, employeeId: id, organizationId },
    });
    if (!doc) throw new NotFoundException('Document not found.');

    await this.scopedPrisma.employeeDocument.updateMany({
      where: { id: docId, organizationId },
      data: {
        status: dto.status,
        reviewReason: dto.reason ?? '',
        reviewedById: actor.id,
        reviewedAt: new Date(),
      },
    });

    const updated = await this.scopedPrisma.employeeDocument.findFirstOrThrow({
      where: { id: docId, organizationId },
    });

    {
      const title = `Document ${dto.status === 'APPROVED' ? 'Approved' : 'Rejected'}`;
      // Names what the document is filed as (a file name like "IMG_2041.jpg" does not say), and what to do after a rejection.
      const again = dto.status === 'REJECTED' && doc.category === EmployeeDocumentCategory.DOCUMENT;
      const message = `Your ${doc.docType} document "${doc.fileName}" has been ${dto.status.toLowerCase()}.${dto.reason ? ` Reason: ${dto.reason.replace(/[.\s]+$/, '')}.` : ''}${again ? ` Please upload your ${doc.docType} again.` : ''}`;
      await this.notificationsService.create({
        organizationId,
        userId: employee.id,
        title,
        message,
        category: NotificationCategory.GENERAL,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'DOCUMENT_STATUS',
        {
          employeeName: employee.name,
          fileName: doc.fileName,
          status: dto.status,
          reason: dto.reason ?? '',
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

    // A REJECTED review can un-complete the profile (the mandatory
    // requirement it was covering needs a valid resubmission again); an
    // APPROVED review can't newly complete it here (addDocument already
    // refreshed completion on upload — approval status isn't part of the
    // "uploaded" check, see areMandatoryDocumentsUploaded), but running
    // this either way keeps the two cases from silently drifting apart.
    await this.refreshProfileCompletion(id, organizationId);

    return withSignedFileUrl(updated);
  }

  // -- Assets --

  async listAssets(id: string, actor: Actor, organizationId: string) {
    this.assertSelfOrHr(actor, id);
    await this.findEmployeeOrThrow(id, organizationId);
    return this.scopedPrisma.employeeAsset.findMany({
      where: { organizationId, employeeId: id, isActive: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  // Org-wide variant of listAssets — backs the standalone Employee Assets
  // screen (Employees > Employee Assets), which browses every employee's
  // allocated assets in one place rather than one profile at a time.
  async listAllAssets(organizationId: string) {
    const rows = await this.scopedPrisma.employeeAsset.findMany({
      where: { organizationId, isActive: true },
      include: {
        employee: { select: { id: true, name: true, employeeId: true, profileImage: true } },
        // The Asset Inventory record this allocation is for (null for older, hand-typed allocations): its id links to the asset page.
        asset: { select: { id: true, assetCode: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    // The person's photo as a link the browser can load, for the Employee column (initials when there is none).
    return rows.map((r) => ({
      ...r,
      employee: r.employee && {
        ...r.employee,
        profileImage: r.employee.profileImage ? signProfilePhotoLink(organizationId, r.employee.profileImage) : null,
      },
    }));
  }

  async allocateAsset(
    id: string,
    dto: CreateEmployeeAssetDto,
    actor: Actor,
    organizationId: string,
  ) {
    const employee = await this.findEmployeeOrThrow(id, organizationId);
    if (!employee.isActive) {
      throw new BadRequestException('This employee is inactive. Assets cannot be allocated to an inactive employee.');
    }
    // assetTag is @@unique([organizationId, assetTag]) at the DB level (NULLs
    // exempt), so a duplicate tag within
    // this org throws Prisma P2002 here — the global AllExceptionsFilter
    // turns that into a clean 409 automatically, same mechanism used for
    // every other unique-constraint conflict in this app, so no manual
    // pre-check or hand-rolled error is needed. Only actually true for a
    // real SQL NULL though — an empty string ('', what the "Asset Tag /
    // Serial (optional)" field sends when left blank) is NOT exempt, so
    // without this normalization the *second* ever asset allocated with no
    // tag 409s (both rows have assetTag=''), not just an actual duplicate
    // tag. Normalize blank/whitespace-only to null so "no tag" means no
    // tag, not a shared empty-string value every asset collides on.
    //
    // dto.assetId is the (entirely optional) link to an Asset Inventory
    // master record. Omitted — which is what the existing free-text form
    // sends — nothing below changes and this method behaves exactly as it
    // did before the inventory module existed. Provided, the inventory
    // record is the source of truth for name/tag/category and is flipped
    // to ASSIGNED once the allocation row lands.
    const inventoryAsset = dto.assetId
      ? await this.scopedPrisma.asset.findFirst({
          where: { id: dto.assetId, organizationId, isActive: true },
          include: { category: { select: { name: true } } },
        })
      : null;
    if (dto.assetId && !inventoryAsset) {
      throw new NotFoundException('Inventory asset not found.');
    }
    if (inventoryAsset && inventoryAsset.status !== 'AVAILABLE') {
      throw new BadRequestException(
        `This asset is not available for allocation (currently ${inventoryAsset.status}).`,
      );
    }

    // employee_assets has its own @@unique([organizationId, assetTag]), so
    // copying an inventory tag down would 409 the second time the SAME
    // inventory asset is allocated (allocate -> return -> re-allocate is
    // normal). The assetId link already identifies the asset exactly, so
    // the tag is left null on the repeat rather than blocking the
    // allocation over a duplicate that isn't really a conflict.
    const inventoryTagTaken =
      inventoryAsset?.assetTag != null &&
      (await this.scopedPrisma.employeeAsset.findFirst({
        where: { organizationId, assetTag: inventoryAsset.assetTag },
        select: { id: true },
      })) != null;

    // The AVAILABLE check above is only a fast-path for a friendly error —
    // two concurrent requests can both pass it. The real guard is the
    // compare-and-swap below: the status flip runs FIRST, inside the same
    // transaction as the EmployeeAsset insert, and only succeeds if the
    // asset is still AVAILABLE at write time. The loser sees count === 0
    // and 409s before any allocation row is created.
    const asset = await this.scopedPrisma.$transaction(async (tx) => {
      if (inventoryAsset) {
        const { count } = await tx.asset.updateMany({
          where: {
            id: inventoryAsset.id,
            organizationId,
            isActive: true,
            status: 'AVAILABLE',
          },
          data: { status: 'ASSIGNED' },
        });
        if (count === 0) {
          throw new ConflictException('This asset is no longer available.');
        }
      }

      return tx.employeeAsset.create({
        data: {
          organizationId,
          employeeId: id,
          // assetType stays the same free-text column it has always been —
          // the inventory's category name is copied into it rather than the
          // column becoming an FK, so nothing about existing rows changes.
          assetType:
            inventoryAsset?.category?.name ??
            inventoryAsset?.categorySpecify ??
            dto.assetType,
          assetName: inventoryAsset?.assetName ?? dto.assetName,
          assetTag: inventoryAsset
            ? inventoryTagTaken
              ? null
              : inventoryAsset.assetTag
            : dto.assetTag?.trim() || null,
          allocatedDate: dto.allocatedDate,
          notes: dto.notes ?? '',
          allocatedById: actor.id,
          assetId: inventoryAsset?.id ?? null,
        },
      });
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'ASSET_ALLOCATED',
      module: 'EMPLOYEE',
      organizationId,
      targetId: asset.id,
      details: {
        employeeId: id,
        assetType: asset.assetType,
        assetName: asset.assetName,
        assetTag: asset.assetTag,
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: id,
      eventKey: 'ASSET_ALLOCATED',
      performedById: actor.id,
      description: `${asset.assetType}: ${asset.assetName}${asset.assetTag ? ` (${asset.assetTag})` : ''}`,
    });

    // Tell the employee what was handed to them. Best-effort - the allocation is already saved.
    const holder = await this.scopedPrisma.user.findFirst({
      where: { id, organizationId },
      select: { name: true, email: true, notificationPreferences: true },
    });
    if (holder) {
      void sendOccasionEmail(this.emailService, this.emailTemplatesService, {
        organizationId,
        to: holder.email,
        occasionKey: 'ASSET_ALLOCATED',
        notificationPreferences: holder.notificationPreferences,
        variables: {
          employeeName: holder.name,
          assetName: asset.assetName,
          assetType: asset.assetType,
          assetTag: asset.assetTag ?? '-',
          allocatedDate: dmyText(asset.allocatedDate),
        },
      });
    }

    return asset;
  }

  async updateAssetStatus(
    id: string,
    assetId: string,
    dto: UpdateEmployeeAssetDto,
    actor: Actor,
    organizationId: string,
  ) {
    const asset = await this.scopedPrisma.employeeAsset.findFirst({
      where: { id: assetId, employeeId: id, organizationId, isActive: true },
    });
    if (!asset) throw new NotFoundException('Asset not found.');
    if (dto.status === 'RETURNED' && !dto.returnedDate) {
      throw new BadRequestException(
        'returnedDate is required when marking an asset returned.',
      );
    }

    // An allocation row only ever moves forward: ALLOCATED -> RETURNED or
    // ALLOCATED -> LOST. Re-sending RETURNED on an already-returned row used
    // to re-run the inventory sync below and flip an asset that had since
    // been re-allocated to someone else back to AVAILABLE (letting it be
    // allocated again — one asset ended up ALLOCATED to several people), and
    // a RETURNED row could be reopened to ALLOCATED.
    if (dto.status === 'ALLOCATED' || asset.status !== 'ALLOCATED') {
      throw new ConflictException(
        `This allocation is already ${asset.status} and cannot be changed to ${dto.status}.`,
      );
    }

    await this.scopedPrisma.$transaction(async (tx) => {
      // Compare-and-swap on the expected current status: of two concurrent
      // requests that both passed the check above, only one flips the row.
      const { count } = await tx.employeeAsset.updateMany({
        where: {
          id: assetId,
          organizationId,
          isActive: true,
          status: 'ALLOCATED',
        },
        data: {
          status: dto.status,
          returnedDate:
            dto.status === 'RETURNED' ? dto.returnedDate : asset.returnedDate,
          // Only ever set (never cleared) on an actual RETURNED transition —
          // records who processed the return, mirroring allocatedById, which
          // is always set at creation time by contrast.
          returnedById:
            dto.status === 'RETURNED' ? actor.id : asset.returnedById,
        },
      });
      if (count === 0) {
        throw new ConflictException(
          'This allocation was already updated by another request.',
        );
      }

      // Status sync back to the Asset Inventory master, for allocations that
      // were made against one (assetId non-null — every pre-inventory row is
      // null here and skips this entirely). The inventory module never
      // assigns; this side effect is the whole of the link in the other
      // direction. Only done when this allocation was the asset's current
      // open allocation — if some other live ALLOCATED row points at the same
      // asset (legacy data), the asset is still held and must stay ASSIGNED.
      if (asset.assetId) {
        const otherOpen = await tx.employeeAsset.count({
          where: {
            organizationId,
            assetId: asset.assetId,
            status: 'ALLOCATED',
            isActive: true,
            id: { not: assetId },
          },
        });
        if (otherOpen === 0) {
          await tx.asset.updateMany({
            where: { id: asset.assetId, organizationId },
            data: {
              status: dto.status === 'RETURNED' ? 'AVAILABLE' : 'LOST',
            },
          });
        }
      }
    });

    const updated = await this.scopedPrisma.employeeAsset.findFirstOrThrow({
      where: { id: assetId, organizationId },
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action:
        dto.status === 'RETURNED' ? 'ASSET_RETURNED' : 'ASSET_STATUS_CHANGED',
      module: 'EMPLOYEE',
      organizationId,
      targetId: assetId,
      details: {
        employeeId: id,
        previousStatus: asset.status,
        newStatus: dto.status,
        returnedDate: updated.returnedDate,
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: id,
      eventKey:
        dto.status === 'RETURNED' ? 'ASSET_RETURNED' : 'ASSET_STATUS_CHANGED',
      performedById: actor.id,
      description: `${asset.assetType}: ${asset.assetName} — ${asset.status} -> ${dto.status}`,
    });

    return updated;
  }

  // Soft delete only — the underlying row is kept for audit-trail
  // integrity (matching removeDocument's hard-delete being fine there
  // since documents carry no allocation/return audit history worth
  // preserving, unlike assets). Deliberately not implemented as "just set
  // status to RETURNED": RETURNED represents a real-world event (the
  // physical asset came back, and requires a returnedDate), whereas delete
  // is a record-management action — e.g. removing a mistaken entry for an
  // asset that was never actually returned, or an ALLOCATED asset that
  // should never have been logged. Reusing RETURNED for that would corrupt
  // the return-workflow's own meaning, so isActive is a separate flag.
  async removeAsset(
    id: string,
    assetId: string,
    actor: Actor,
    organizationId: string,
  ) {
    const asset = await this.scopedPrisma.employeeAsset.findFirst({
      where: { id: assetId, employeeId: id, organizationId, isActive: true },
    });
    if (!asset) throw new NotFoundException('Asset not found.');

    await this.scopedPrisma.employeeAsset.updateMany({
      where: { id: assetId, organizationId },
      data: { isActive: false },
    });

    await this.auditLogService.log({
      actorId: actor.id,
      action: 'ASSET_REMOVED',
      module: 'EMPLOYEE',
      organizationId,
      targetId: assetId,
      details: {
        employeeId: id,
        assetType: asset.assetType,
        assetName: asset.assetName,
        assetTag: asset.assetTag,
      },
    });
    await this.timelineService.logEvent({
      organizationId,
      employeeId: id,
      eventKey: 'ASSET_REMOVED',
      performedById: actor.id,
      description: `${asset.assetType}: ${asset.assetName}${asset.assetTag ? ` (${asset.assetTag})` : ''}`,
    });

    return { success: true };
  }
}
