// Purpose: Backs the multi-step Setup Wizard / Organization Settings screens — per-section field writes,
// branding/logo URL signing, setup completion/reset, and the Face API webhook key.
// Responsibilities: Owns SECTION_FIELDS as the real security boundary (a client can send any JSON body, only
// whitelisted keys per section are ever written) and derives the narrower attendancePayrollPrefs from
// orgPayrollAttendancePrefs on every policies-section write that includes it.
// Important: regenerateFaceApiKey() replaces the old single process-wide FACE_API_KEY that let anyone
// holding it forge attendance webhooks for ANY organization; the generated key is shown once and never
// exposed again on a read path, same as a generated employee password.
import { readSessionPolicy } from '../auth/session-policy';
import { isDeepStrictEqual } from 'util';
import { LEAVE_TYPE_CODES } from '../common/reserved-codes';
import { ModuleAccessService } from '../module-access/module-access.service';
import { readLoginPolicy } from '../common/no-email';
import { AttendanceService } from '../attendance/attendance.service';
import { wfhDaysPerMonthOf } from './org-wfh-policy';
import {
  netWorkingHours,
  shiftConsistencyError,
} from '../attendance/shift-hours';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { AuditModule, Organization, Role, User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PRISMA_CLIENT } from '../prisma/prisma.module';
import type { ExtendedPrismaClient } from '../prisma/prisma.module';
import { takenEmployeeIdPrefixes } from '../common/employee-id-prefixes';
import { employeeIdPrefixOf, prefixesClash } from '../company-brands/brand-rules';
import { AuditLogService } from '../audit-log/audit-log.service';
import { EmailService } from '../notifications/email.service';
import { EmailTemplatesService } from '../email-templates/email-templates.service';
import { cascadeOrgAttendanceDefaults } from '../departments/org-attendance-sync';
import { DEFAULT_SCHEDULE_KEYS, defaultScheduleIdOf, prefsFromSchedule } from '../work-schedules/company-default';
import type { OrganizationAttendancePrefs } from '../attendance/attendance-shift-config';
import { frontendUrl } from '../common/frontend-url';
import {
  button,
  checkList,
  emailBody,
  notice,
  paragraph,
} from '../email-templates/email-layout';
import {
  signFileToken,
  resolveIncomingFileValue,
  SESSION_ASSET_TTL_SECONDS,
} from '../files/file-token';
import { normalizeOrgFields, validateOrgFields } from './org-validators';
import {
  FIELD_KINDS,
  deepMerge,
  isPlainObject,
  validateSectionData,
  validateSetupStep,
  WIZARD_STEP_COUNT,
} from './org-settings-validation';
import { RedisCacheService } from '../common/redis-cache';
import {
  previewDocumentNumber,
  type DocumentNumberingEntry,
} from './document-numbering';
import { readOrgLeaveSwitches } from './org-leave-switches';

type Actor = Omit<User, 'password'>;

interface SignatoryEntry {
  id?: string;
  name?: string;
  designation?: string;
  signatureUrl?: string | null;
  signatureMeta?: { name: string; size: number } | null;
  isPrimary?: boolean;
}

const BRANDING_URL_FIELDS = [
  'companyLogoUrl',
  'faviconUrl',
  'reportLogoUrl',
  'emailLogoUrl',
  'letterHeaderUrl',
  'letterFooterUrl',
  'sealUrl',
] as const;

// Whitelist of writable fields per Setup Wizard / Organization Settings
// section, ported verbatim from the original release's SECTION_FIELDS — the real
// security boundary: a client can send any JSON body, only these keys are
// ever written per section. `employeeTypes` and `workArrangement` are valid
// sections but aren't part of the 9-step wizard flow — edited elsewhere
// (Employees page / a settings toggle), same as before.
// The 8 keys Organization.attendancePayrollPrefs and
// orgPayrollAttendancePrefs both carry identically-named — see
// updateSection's 'policies' branch and attendance-shift-config.ts's
// OrganizationAttendancePrefs.
const ATTENDANCE_PREFS_KEYS = [
  'defaultShiftStartTime',
  'defaultShiftEndTime',
  'defaultLateInThresholdMinutes',
  'defaultEarlyOutThresholdMinutes',
  'defaultMinHoursForPresent',
  'defaultMinHoursForHalfDay',
  'weekendDays',
  // 2nd/4th Saturday style weeks: [{ day: 6, occurrences: [2, 4] }]
  'alternateWeeklyOffs',
  'defaultBreakMinutes',
  // The company's attendance rules (late-arrival cut-off, regularization, late-mark deduction, alerts): the engine,
  // payroll and the alerts read them from attendancePayrollPrefs.
  'attendanceRules',
] as const;

const SECTION_FIELDS: Record<string, string[]> = {
  // companyLogoUrl/assetMeta are also editable from this tab (the Setup
  // Wizard's Company Profile step has its own logo uploader alongside
  // Branding's) — must be whitelisted here too, or a save from this tab
  // silently drops the logo the user just uploaded.
  profile: [
    'companyName',
    'legalName',
    'tagline',
    'description',
    'companyLogoUrl',
    'assetMeta',
  ],
  registration: [
    'gstin',
    'pan',
    'tan',
    'cin',
    'registrationNumber',
    'lin',
    'msmeRegistrationNumber',
    'epfoEstablishmentCode',
    'esicEmployerCode',
    'ptRegistrationNumber',
    'labourLicenseNumber',
  ],
  contact: [
    'registeredAddress',
    'corporateAddress',
    'city',
    'state',
    'country',
    'pincode',
    'phone',
    'mobile',
    'contactEmail',
    'website',
  ],
  branding: [
    'primaryColor',
    'secondaryColor',
    'headingFont',
    'bodyFont',
    'companyLogoUrl',
    'faviconUrl',
    'reportLogoUrl',
    'emailLogoUrl',
    'letterHeaderUrl',
    'letterFooterUrl',
    'assetMeta',
    'watermarkLogo',
  ],
  signatory: ['signatories'],
  // Combined General Settings tab — org.policies and the shift-default
  // blob save together from one PATCH now (previously a separate
  // 'attendancePayroll' section/tab).
  // The two regularization caps live in General Settings too (blank = no limit).
  policies: [
    // The company's Work From Home switch (Attendance tab).
    'enableWFH',
    'enableCompOff',
    'policies',
    'orgPayrollAttendancePrefs',
    'regularizationMonthlyLimit',
    'regularizationResubmitLimit',
  ],
  documentNumbering: ['documentNumbering'],
  employeeTypes: ['customEmployeeTypes'],
  workArrangement: [
    'enableWFH',
    'wfhAutoApproveIfNoAction',
    'wfhAutoApproveHours',
    'wfhOverdueAction',
    'regularizationAutoApproveIfNoAction',
    'regularizationAutoApproveHours',
    'regularizationWindowDays',
    'regularizationMonthlyLimit',
    'regularizationResubmitLimit',
  ],
};

const REQUIRED_FOR_COMPLETION = [
  'companyName',
  'legalName',
  'companyLogoUrl',
  'contactEmail',
  'phone',
  'website',
  'registeredAddress',
  'corporateAddress',
  'city',
  'state',
  'country',
  'pincode',
];

// JSON-blob sub-keys also required before setup can complete — mirrors
// exactly what the wizard's own per-step gating already requires
// (frontend/src/utils/orgValidation.js validateStep: REQUIRED_POLICY_KEYS,
// REQUIRED_ATTENDANCE_PAYROLL_KEYS, and documentNumbering's employeeId/
// payslip formats), so the server can't be finished via direct API calls
// with those steps skipped. Registration Details and Authorized Signatory
// deliberately add nothing: the wizard treats every field on those two
// steps as optional (format-checked only), so requiring them here would
// invent a requirement the UI never collects.
const REQUIRED_POLICY_KEYS = [
  'financialYearStartMonth',
  'timezone',
  'currency',
  'dateFormat',
  'timeFormat',
  'defaultNoticeDays',
  'language',
];
const REQUIRED_ATTENDANCE_PREFS_KEYS = [
  'defaultShiftStartTime',
  'defaultShiftEndTime',
  'defaultLateInThresholdMinutes',
  'defaultEarlyOutThresholdMinutes',
  'defaultMinHoursForPresent',
  'defaultMinHoursForHalfDay',
  'defaultWorkWeek',
  'defaultBreakMinutes',
  'defaultWorkingHoursPerDay',
];
const REQUIRED_DOCUMENT_NUMBERING_TYPES = ['employeeId', 'payslip'];

function isBlank(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return typeof value === 'string' && value.trim() === '';
}

// Validates the merged default-shift preferences and stamps the derived working hours onto them.
function applyShiftConsistency(prefs: Record<string, unknown>): void {
  const start = prefs.defaultShiftStartTime;
  const end = prefs.defaultShiftEndTime;
  if (typeof start !== 'string' || typeof end !== 'string') return;
  const rawBreak = prefs.defaultBreakMinutes;
  // An explicitly blanked break was already rejected by validateSectionData; one that was never set (a partial write
  // to an organization that predates the field) is left alone here and caught by "complete setup".
  if (rawBreak === undefined || rawBreak === null || rawBreak === '') return;
  const breakMinutes = Number(rawBreak);
  const num = (v: unknown) =>
    v === undefined || v === null || v === '' ? undefined : Number(v);
  const message = shiftConsistencyError({
    startTime: start,
    endTime: end,
    breakMinutes,
    minHoursForPresent: num(prefs.defaultMinHoursForPresent),
    minHoursForHalfDay: num(prefs.defaultMinHoursForHalfDay),
    crossesMidnight:
      typeof prefs.defaultCrossesMidnight === 'boolean'
        ? prefs.defaultCrossesMidnight
        : undefined,
  });
  if (message) throw new BadRequestException(message);
  const net = netWorkingHours(start, end, breakMinutes);
  if (net !== null) prefs.defaultWorkingHoursPerDay = net;
}

function missingJsonRequirements(org: Organization): string[] {
  const missing: string[] = [];
  const policies = isPlainObject(org.policies) ? org.policies : {};
  for (const key of REQUIRED_POLICY_KEYS) {
    if (isBlank(policies[key])) missing.push(`policies.${key}`);
  }
  const prefs = isPlainObject(org.orgPayrollAttendancePrefs)
    ? org.orgPayrollAttendancePrefs
    : {};
  for (const key of REQUIRED_ATTENDANCE_PREFS_KEYS) {
    if (isBlank(prefs[key])) missing.push(`orgPayrollAttendancePrefs.${key}`);
  }
  const numbering = isPlainObject(org.documentNumbering)
    ? org.documentNumbering
    : {};
  for (const type of REQUIRED_DOCUMENT_NUMBERING_TYPES) {
    const entry = numbering[type];
    if (!isPlainObject(entry) || isBlank(entry.format)) {
      missing.push(`documentNumbering.${type}.format`);
    }
  }
  return missing;
}

@Injectable()
export class OrganizationSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(PRISMA_CLIENT) private readonly scopedPrisma: ExtendedPrismaClient,
    private readonly auditLogService: AuditLogService,
    private readonly emailService: EmailService,
    private readonly cache: RedisCacheService,
    private readonly emailTemplatesService: EmailTemplatesService,
    private readonly attendanceService: AttendanceService,
    private readonly moduleAccess: ModuleAccessService,
  ) {}

  // The company's public contact details and primary signatory, to prefill a new payslip template. HR may read these (they
  // print on every payslip) without being given the whole Admin-only settings document.
  async getContactForTemplates(organizationId: string) {
    const org = await this.findOrThrow(organizationId);
    const signatories = (org.signatories ?? []) as { name?: string; designation?: string; isPrimary?: boolean }[];
    const primary = signatories.find((s) => s.isPrimary) ?? signatories[0];
    return {
      contactEmail: org.contactEmail ?? '',
      website: org.website ?? '',
      phone: org.phone ?? '',
      registeredAddress: org.registeredAddress ?? '',
      signatoryName: primary?.name ?? '',
      signatoryDesignation: primary?.designation ?? '',
    };
  }

  // Only the shift and weekly-off defaults (orgPayrollAttendancePrefs): what Work Schedules and Departments start new schedules
  // and departments from. HR needs these to do their job, without being given the whole Admin-only settings document.
  async getAttendancePrefs(organizationId: string) {
    const org = await this.findOrThrow(organizationId);
    return { orgPayrollAttendancePrefs: org.orgPayrollAttendancePrefs ?? {} };
  }

  private async findOrThrow(organizationId: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
    });
    if (!org) throw new NotFoundException('Organization not found.');
    return org;
  }

  // Own narrow ADMIN/HR-scoped read/write (rather than the broad
  // ADMIN-only settings/:section route, or updateSection's full-org
  // response) — same reasoning as Employee Categories' own dedicated endpoints:
  // HR should be able to see and set this without also getting the rest
  // of Organization Settings (statutory numbers, email domain, etc.),
  // which stays ADMIN-only.
  async getAutoApprovalSettings(organizationId: string) {
    const org = await this.findOrThrow(organizationId);
    return {
      wfhAutoApproveIfNoAction: org.wfhAutoApproveIfNoAction,
      wfhAutoApproveHours: org.wfhAutoApproveHours,
      wfhOverdueAction: org.wfhOverdueAction,
      regularizationAutoApproveIfNoAction:
        org.regularizationAutoApproveIfNoAction,
      regularizationAutoApproveHours: org.regularizationAutoApproveHours,
      regularizationWindowDays: org.regularizationWindowDays,
      regularizationMonthlyLimit: org.regularizationMonthlyLimit,
      regularizationResubmitLimit: org.regularizationResubmitLimit,
    };
  }

  async updateAutoApprovalSettings(
    organizationId: string,
    body: Record<string, unknown>,
    actorId: string,
  ) {
    const allowedFields = [
      'wfhAutoApproveIfNoAction',
      'wfhAutoApproveHours',
      'wfhOverdueAction',
      'regularizationAutoApproveIfNoAction',
      'regularizationAutoApproveHours',
      'regularizationWindowDays',
      'regularizationMonthlyLimit',
      'regularizationResubmitLimit',
    ];
    const data: Record<string, unknown> = {};
    for (const field of allowedFields) {
      if (field in body) data[field] = body[field];
    }
    // A blank limit means "no limit": stored as NULL, never as an empty string.
    for (const field of [
      'regularizationMonthlyLimit',
      'regularizationResubmitLimit',
    ]) {
      if (data[field] === '' || data[field] === undefined) {
        if (field in data) data[field] = null;
      }
    }
    validateSectionData(data);

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { ...data, updatedAt: new Date() },
    });

    await this.auditLogService.log({
      actorId,
      action: 'ORGANIZATION_SETTINGS_UPDATED',
      module: AuditModule.ORGANIZATION,
      organizationId,
      details: { section: 'autoApproval', fields: Object.keys(data) },
    });

    return this.getAutoApprovalSettings(organizationId);
  }

  // Stored URL fields hold durable relativeKeys (never signed URLs — see
  // file-token.ts), so every response that surfaces one signs it fresh,
  // same pattern as PolicyDocument's withSignedUrl in the documents module.
  private withSignedUrls(org: Organization) {
    // faceApiKeyHash is a webhook secret's hash, not settings data — the
    // plain key is shown once at generation time only (regenerateFaceApiKey's
    // return value), never on a read path, same "not retrievable afterwards"
    // handling as a generated employee password.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- discarding the secret deliberately
    const { faceApiKeyHash, ...rest } = org;
    const signed: Record<string, unknown> = { ...rest };
    for (const field of BRANDING_URL_FIELDS) {
      const value = org[field];
      if (value) {
        signed[field] =
          `/files/${signFileToken(org.id, value, SESSION_ASSET_TTL_SECONDS)}`;
      }
    }
    const signatories = org.signatories as unknown as SignatoryEntry[];
    if (Array.isArray(signatories)) {
      signed.signatories = signatories.map((s) => ({
        ...s,
        signatureUrl: s.signatureUrl
          ? `/files/${signFileToken(org.id, s.signatureUrl, SESSION_ASSET_TTL_SECONDS)}`
          : s.signatureUrl,
      }));
    }
    return signed;
  }

  async getFull(organizationId: string, actor: Actor) {
    const org = await this.findOrThrow(organizationId);
    return { ...this.withSignedUrls(org), canEdit: actor.role === Role.ADMIN };
  }

  // Deliberately never exposes registration/contact data — safe to
  // read by any authenticated user (used for in-app branding, e.g. logo in
  // the header), unlike the original release's stale "public" naming (it's
  // actually authenticated too, see org-validators research notes).
  async getPublicBranding(organizationId: string) {
    const org = await this.findOrThrow(organizationId);
    const signed = this.withSignedUrls(org);
    const loginPolicy = readLoginPolicy(org.policies);
    // Income tax off => no TDS and no Form 130; the apps hide every Form 130 surface. Missing row reads as on (the default).
    const payrollFlags = await this.prisma.payrollSettings.findFirst({ where: { organizationId }, select: { incomeTaxEnabled: true } });
    // Control Panel switches that override the company's own setting: off there means off in every app.
    const switchedOff = await this.moduleAccess.disabledFor(organizationId);
    const policies = (org.policies ?? {}) as {
      currencySymbol?: string;
      defaultNoticeDays?: number;
      dateFormat?: string;
      timeFormat?: string;
      autoCarryForwardEnabled?: boolean;
      wfhDaysPerMonth?: number | null;
    };
    const attendancePayrollPrefs = (org.orgPayrollAttendancePrefs ?? {}) as {
      enableTaxDeclaration?: boolean;
      requireSelfieForPunch?: boolean;
      locationMode?: string;
      attendanceMethod?: string;
    };
    return {
      isInitialized: org.isInitialized,
      // How people sign in, and whether someone may have no email (Policies > Sign-in); the Add Employee form follows them.
      loginMethod: loginPolicy.method,
      // How long a sign-in may sit idle, and how long it may last from login (0 = no limit); the apps sign people out by them.
      sessionIdleMinutes: readSessionPolicy(org.policies).idleMinutes,
      sessionMaxHours: readSessionPolicy(org.policies).maxHours,
      allowNoEmail: loginPolicy.allowNoEmail,
      incomeTaxEnabled: payrollFlags?.incomeTaxEnabled !== false,
      companyName: org.companyName,
      tagline: org.tagline,
      companyLogoUrl: signed.companyLogoUrl,
      // Durable relativeKey (never a signed URL — see file-token.ts),
      // alongside the ready-to-display signed companyLogoUrl above — needed
      // by anything that wants to *persist* the org's logo elsewhere (e.g.
      // Payroll Templates prefilling a new template), since storing the
      // signed form would silently expire and 404 later.
      companyLogoKey: org.companyLogoUrl,
      faviconUrl: signed.faviconUrl,
      primaryColor: org.primaryColor,
      secondaryColor: org.secondaryColor,
      headingFont: org.headingFont,
      bodyFont: org.bodyFont,
      enableWFH: org.enableWFH && !switchedOff.has('module.feature_wfh'),
      // Work From Home days allowed per month (null = no limit): the denominator of the profile's WFH balance.
      wfhDaysPerMonth: wfhDaysPerMonthOf(policies.wfhDaysPerMonth),
      // Drives every hardcoded-₹ display across the app (see
      // frontend/src/utils/currency.ts) — read from Policies' currency
      // symbol so switching it in Setup/Organization Settings changes the
      // symbol everywhere, not just the Policies tab itself.
      currencySymbol: policies.currencySymbol || '₹',
      // Lets Offboarding suggest a Last Working Day (resignation date +
      // this many days) without every caller needing ADMIN-only access to
      // the full /organizations/settings payload.
      // 0 is a valid setting (no notice period), so only a missing / non-numeric value falls back to 30.
      defaultNoticeDays:
        policies.defaultNoticeDays !== undefined &&
        policies.defaultNoticeDays !== null &&
        Number.isFinite(Number(policies.defaultNoticeDays))
          ? Number(policies.defaultNoticeDays)
          : 30,
      // Drives every date/time display across the app (see
      // frontend/src/utils/date.js and backend-v2/src/payroll/format-date.ts)
      // — same "read from Policies, apply everywhere" pattern as
      // currencySymbol above, not hardcoded to DD-MM-YYYY/12-hour.
      // Fixed for every organisation: dates are always DD-MM-YYYY (the General Settings field is read-only).
      dateFormat: 'DD-MM-YYYY',
      timeFormat: policies.timeFormat === '24' ? '24' : '12',
      // Org-wide "employee can't see or do anything on Tax Declaration"
      // switch — defaults to enabled (undefined !== false) so orgs that
      // predate this setting keep working exactly as before. Read by
      // TaxDeclarationsService (blocks the EMPLOYEE-tier endpoints
      // entirely when off) and the frontend (hides the nav link + shows a
      // disabled state instead of the form).
      enableTaxDeclaration:
        attendancePayrollPrefs.enableTaxDeclaration !== false,
      // Org default for "Require selfie at check-in / check-out" (unset =
      // required). Each employee's own setting can override it — see
      // common/selfie-requirement.ts; the employee form shows the result.
      requireSelfieForPunch:
        attendancePayrollPrefs.requireSelfieForPunch !== false,
      // Org default for what location a check-in/out needs (unset = ENFORCED). An employee's own setting can
      // override it - see common/location-requirement.ts.
      locationMode: ['ENFORCED', 'RECORD_ONLY', 'NOT_NEEDED'].includes(
        attendancePayrollPrefs.locationMode as string,
      )
        ? attendancePayrollPrefs.locationMode
        : 'ENFORCED',
      // Org default for how attendance is marked (unset = BOTH: the app and the office device). An employee's own setting can
      // override it - see common/attendance-method.ts.
      attendanceMethod: ['MOBILE', 'BIOMETRIC', 'BOTH'].includes(attendancePayrollPrefs.attendanceMethod as string)
        ? attendancePayrollPrefs.attendanceMethod
        : 'BOTH',
      // Lets Leave Types disable its manual "Run Year-End Carry Forward"
      // button when the automatic Jan 1st cron already covers it, without
      // needing ADMIN-only access to the full /organizations/settings
      // payload — same rationale as defaultNoticeDays/enableTaxDeclaration
      // above.
      autoCarryForwardEnabled: !!policies.autoCarryForwardEnabled,
      // Company-wide leave switches (see org-leave-switches.ts) — the Leave
      // Types form greys out each section when its switch is off, and the
      // employee encashment screens (web + mobile) hide the request form.
      ...readOrgLeaveSwitches(org.policies),
      ...(switchedOff.has('module.feature_leave_encashment') && { allowLeaveEncashment: false }),
      // Org's configured IANA timezone (defaults to Asia/Kolkata — see the
      // Organization schema). Needed client-side wherever a user enters a
      // wall-clock time that must be converted to UTC before being sent to
      // an endpoint that stores/interprets timestamps as UTC (e.g. the
      // attendance Excel import) — see attendance-import date handling.
      timezone: org.timezone,
    };
  }

  async updateSection(
    organizationId: string,
    section: string,
    body: Record<string, unknown>,
    actorId: string,
  ) {
    const allowedFields = SECTION_FIELDS[section];
    if (!allowedFields) {
      throw new BadRequestException(`Unknown settings section: ${section}`);
    }

    const data: Record<string, unknown> = {};
    for (const field of allowedFields) {
      if (field in body) data[field] = body[field];
    }
    // A blank regularization cap means "no limit": stored as NULL, never ''.
    for (const f of [
      'regularizationMonthlyLimit',
      'regularizationResubmitLimit',
    ]) {
      if (data[f] === '') data[f] = null;
    }

    // Type/shape/range guard — a wrong-typed value (e.g. companyName:
    // 12345, documentNumbering: "x") is a 400 here, never a Prisma 500 or
    // a silently-corrupted JSON column.
    validateSectionData(data);
    // An employee ID prefix is unique across companies (it is what lets an employee sign in with their ID), so a new employee ID format
    // cannot reuse another company's prefix.
    const newIdFormat = (data.documentNumbering as { employeeId?: { format?: string } } | undefined)?.employeeId?.format;
    if (typeof newIdFormat === 'string') {
      const current = (await this.prisma.organization.findUnique({ where: { id: organizationId }, select: { documentNumbering: true } }))?.documentNumbering as { employeeId?: { format?: string } } | null;
      if (newIdFormat !== current?.employeeId?.format) {
        const prefix = employeeIdPrefixOf(newIdFormat);
        const taken = await takenEmployeeIdPrefixes(this.prisma, organizationId);
        if (prefix && taken.some((t) => prefixesClash(prefix, t))) {
          throw new BadRequestException(`The employee ID prefix "${prefix}" is already used by another company. Pick a different prefix so employee IDs stay unique.`);
        }
      }
    }
    // Optional wizard-progress advancement, allowed alongside any section's
    // payload.
    const setupStep =
      body.setupStep === undefined
        ? undefined
        : validateSetupStep(body.setupStep);

    // Partial PATCH semantics for JSON-object columns: deep-merge the
    // incoming object into the stored one so e.g. {policies:
    // {financialYearStartMonth: 4}} can't wipe currencySymbol/dateFormat/
    // etc. Arrays (signatories, customEmployeeTypes, weekendDays) are
    // still replaced wholesale — that IS their edit model.
    const jsonObjectFields = Object.keys(data).filter(
      (f) => FIELD_KINDS[f] === 'object',
    );
    // The date format is fixed at DD-MM-YYYY: whatever a client sends (or an older save left behind) is stored as that.
    const incomingPolicies = data.policies as
      Record<string, unknown> | undefined;
    if (incomingPolicies && typeof incomingPolicies === 'object') {
      incomingPolicies.dateFormat = 'DD-MM-YYYY';
    }
    // "Email only" would lock out anyone who has no email (they sign in with the employee ID): refuse it while such people exist.
    if (section === 'policies' && (incomingPolicies as { loginMethod?: unknown } | undefined)?.loginMethod === 'EMAIL') {
      const noEmail = await this.prisma.user.count({ where: { organizationId, isActive: true, email: { endsWith: '.invalid' } } });
      if (noEmail > 0) {
        throw new BadRequestException(
          `${noEmail} active ${noEmail === 1 ? 'person has' : 'people have'} no email and sign in with the employee ID, so "Email only" would lock them out. Give them an email address first, or choose "Email or employee ID".`,
        );
      }
    }
    // The financial year decides how every payslip, declaration and tax figure is grouped: once payroll has been run it
    // cannot move without re-labelling years already processed.
    const newFyStart = (incomingPolicies as { financialYearStartMonth?: unknown } | undefined)?.financialYearStartMonth;
    if (section === 'policies' && newFyStart !== undefined && newFyStart !== null && newFyStart !== '') {
      const [current, anyRun] = await Promise.all([
        this.prisma.payrollSettings.findFirst({ where: { organizationId }, select: { financialYearStartMonth: true } }),
        this.prisma.payrollRun.findFirst({ where: { organizationId }, select: { id: true } }),
      ]);
      const existingPolicies = (await this.findOrThrow(organizationId)).policies as { financialYearStartMonth?: unknown } | null;
      const currentMonth = Number(existingPolicies?.financialYearStartMonth) || current?.financialYearStartMonth || 4;
      if (anyRun && Number(newFyStart) !== currentMonth) {
        throw new BadRequestException(
          'The financial year start month cannot be changed once payroll has been run - it would re-label the years already processed.',
        );
      }
    }
    if (jsonObjectFields.length > 0) {
      const existingOrg = await this.findOrThrow(organizationId);
      for (const field of jsonObjectFields) {
        data[field] = deepMerge(
          (existingOrg as unknown as Record<string, unknown>)[field],
          data[field] as Record<string, unknown>,
        );
      }
    }

    // Default shift: the break is mandatory, the shift/break/minimum-hours combination must be consistent, and
    // "working hours per day" is not typed - it is always (end - start) - break, computed here from the merged values
    // so it can never disagree with the shift.
    if (data.orgPayrollAttendancePrefs) {
      applyShiftConsistency(
        data.orgPayrollAttendancePrefs as Record<string, unknown>,
      );
    }

    // Same trap resolveIncomingFileValue's comment describes for Payroll
    // Templates — the client's own state for a logo/signature field is
    // whatever the last GET response signed it into, and most saves never
    // touch that specific field, so a stale signed URL would otherwise
    // silently overwrite the durable key on every unrelated save.
    const needsBrandingFix = BRANDING_URL_FIELDS.some((f) => f in data);
    const signatoriesIncoming = data.signatories as
      SignatoryEntry[] | undefined;
    if (needsBrandingFix || signatoriesIncoming) {
      const existingOrg = await this.findOrThrow(organizationId);
      for (const field of BRANDING_URL_FIELDS) {
        if (field in data) {
          data[field] = resolveIncomingFileValue(
            organizationId,
            data[field],
            existingOrg[field],
          );
        }
      }
      if (signatoriesIncoming) {
        const existingByI = existingOrg.signatories as unknown as
          SignatoryEntry[] | null;
        data.signatories = signatoriesIncoming.map((s, i) => ({
          ...s,
          signatureUrl: resolveIncomingFileValue(
            organizationId,
            s.signatureUrl ?? null,
            existingByI?.[i]?.signatureUrl ?? null,
          ),
        }));
      }
    }

    if (
      section === 'registration' ||
      section === 'contact' ||
      section === 'profile'
    ) {
      normalizeOrgFields(data);
      const error = validateOrgFields(data);
      if (error) throw new BadRequestException(error);
    }
    // Timezone is stored twice — Organization.timezone (PATCH
    // /organizations/me) and policies.timezone (this wizard, the one the UI
    // actually edits and displays). Mirror policies.timezone into the
    // column on every write (and vice versa in OrganizationsService.
    // updateOwn) so the two can never disagree. NOTE: the timezone is
    // currently INFORMATIONAL ONLY — no date-boundary logic (attendance,
    // HR events, leave tracker, payroll) consumes either copy yet; they
    // all use UTC/plain calendar dates. Wiring it in is a separate change.
    // (IANA validity is checked in validateSectionData.)
    const policiesTz = (data.policies as { timezone?: unknown } | undefined)
      ?.timezone;
    if (typeof policiesTz === 'string') {
      data.timezone = policiesTz;
    }
    if (section === 'profile' && typeof data.companyName === 'string') {
      const name = data.companyName.trim();
      if (name.length > 200 || /\p{Cc}/u.test(name)) {
        throw new BadRequestException(
          'companyName must be at most 200 characters with no control characters.',
        );
      }
      data.companyName = name;
    }
    let previousAttendancePrefs: OrganizationAttendancePrefs | null = null;
    let overtimePolicyChanged = false;
    if (section === 'policies' && data.orgPayrollAttendancePrefs) {
      // attendancePayrollPrefs (read by AttendanceService.
      // recalculateAttendanceForDay) had no write path at all before this
      // — an admin editing shift timings/thresholds here via the Setup
      // Wizard silently never reached actual attendance calculation,
      // which kept using the schema's hardcoded defaults forever. Derive
      // the narrower field from the 7 overlapping keys on every write.
      // data.orgPayrollAttendancePrefs has already been deep-merged
      // against the stored value above, so both columns are derived from
      // the exact same merged object and can't diverge. The existing
      // attendancePayrollPrefs is merged underneath too, so a key only
      // ever present there (legacy rows) isn't dropped.
      const existingOrg = await this.findOrThrow(organizationId);
      previousAttendancePrefs =
        existingOrg.attendancePayrollPrefs as OrganizationAttendancePrefs | null;
      const overtimeOf = (p: unknown) => (p as { overtimePolicy?: unknown } | null)?.overtimePolicy ?? null;
      overtimePolicyChanged = !isDeepStrictEqual(overtimeOf(existingOrg.orgPayrollAttendancePrefs), overtimeOf(data.orgPayrollAttendancePrefs));
      const effectivePrefs = data.orgPayrollAttendancePrefs as Record<
        string,
        unknown
      >;
      // With a company default schedule chosen, its timing is edited on Work Schedules: a save here cannot change it.
      const kept = (existingOrg.attendancePayrollPrefs ?? {}) as Record<string, unknown>;
      if (defaultScheduleIdOf(kept)) {
        for (const key of DEFAULT_SCHEDULE_KEYS) if (key in kept) effectivePrefs[key] = kept[key];
      } else {
        delete effectivePrefs.defaultScheduleId;
      }
      const derived = ATTENDANCE_PREFS_KEYS.reduce(
        (acc, key) => {
          if (key in effectivePrefs) acc[key] = effectivePrefs[key];
          return acc;
        },
        {} as Record<string, unknown>,
      );
      data.attendancePayrollPrefs = deepMerge(
        existingOrg.attendancePayrollPrefs,
        derived,
      );
    }

    if (setupStep !== undefined) data.setupStep = setupStep;

    // Waiting comp-off cannot be reviewed once it is switched off, so it has to be decided first.
    if (data.enableCompOff === false) {
      const [claims, leaves] = await Promise.all([
        this.prisma.compOff.count({ where: { organizationId, status: 'PENDING' } }),
        this.prisma.leave.count({ where: { organizationId, status: 'PENDING', leaveType: { code: LEAVE_TYPE_CODES.COMPOFF } } }),
      ]);
      if (claims + leaves > 0) {
        throw new BadRequestException(
          `Comp-off cannot be switched off yet: ${claims} comp-off request(s) and ${leaves} comp-off leave request(s) are still waiting. Approve or reject them first.`,
        );
      }
    }

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        ...data,
        updatedAt: new Date(),
      },
    });

    await this.auditLogService.log({
      actorId,
      action: 'ORGANIZATION_SETTINGS_UPDATED',
      module: AuditModule.ORGANIZATION,
      organizationId,
      details: { section, fields: Object.keys(data) },
    });
    if ('enableWFH' in data || 'enableCompOff' in data) this.moduleAccess.forget?.(organizationId);

    if (section === 'policies' && data.attendancePayrollPrefs) {
      // Departments default their thresholds / min hours / break time from the org: those still on the old
      // org value follow the new one, customised departments keep theirs.
      await cascadeOrgAttendanceDefaults(
        this.prisma,
        organizationId,
        previousAttendancePrefs,
        data.attendancePayrollPrefs,
      );
      // Days already recorded (punched, uploaded or corrected) are judged again under the new defaults and rules -
      // late-in / early-out, minimum hours, break, the late-arrival cut-off - so Late / Half Day follow them. When the
      // settings really changed, that covers all past days; a save that changed nothing keeps to the last two months.
      const everyone = await this.scopedPrisma.user.findMany({
        where: { organizationId, isActive: true },
        select: { id: true },
      });
      if (everyone.length) {
        const changed = !isDeepStrictEqual(previousAttendancePrefs, data.attendancePayrollPrefs);
        void this.attendanceService.rederiveCurrentMonth(organizationId, [], actorId, everyone.map((u) => u.id), changed);
      }
      // Some rules only act at payroll (late-mark deduction, half-day deduction and cover): no attendance day changes, so
      // nothing above would tell a payroll already calculated that it is out of date. When the rules changed, every run
      // not yet locked is marked out of date; "Recalculate outdated" then brings it up to the new rules. Locked and paid
      // runs are untouched.
      const rulesOf = (p: unknown) => (p as { attendanceRules?: unknown } | null)?.attendanceRules ?? null;
      if (!isDeepStrictEqual(rulesOf(previousAttendancePrefs), rulesOf(data.attendancePayrollPrefs))) {
        await this.scopedPrisma.payrollRun.updateMany({
          where: {
            organizationId,
            isFinalSettlement: false,
            runSequence: 0,
            importedAt: null,
            status: { in: ['CALCULATED', 'VERIFIED', 'APPROVED'] },
          },
          data: { status: 'CALCULATED', inputsChangedAt: new Date() },
        });
      }
    }

    // The overtime policy changed: overtime suggested from punches and still waiting for a decision is judged again under
    // it, for every day not in a locked or paid payroll month (not only this and last month). One no longer qualifying is
    // removed, the others get their new hours, type and rate. Overtime already approved or rejected is never touched.
    if (overtimePolicyChanged) {
      void this.attendanceService.recheckPendingOvertime(organizationId, actorId).catch(() => undefined);
    }

    if (section === 'policies' && data.orgPayrollAttendancePrefs) {
      // A convenience on top of the save that has already succeeded: if it cannot be created, the settings stay saved.
      try {
        await this.ensureDefaultWorkSchedule(
          organizationId,
          data.orgPayrollAttendancePrefs as Record<string, unknown>,
        );
      } catch (err) {
        new Logger(OrganizationSettingsService.name).warn(
          `Default work schedule not created for ${organizationId}: ${(err as Error).message}`,
        );
      }
    }

    if (section === 'policies') {
      // PayrollSettingsService.getOrCreate overlays currency/currency
      // Symbol/financialYearStartMonth from this same policies JSON on
      // every read, cached for 5 minutes — without this, a Policies save
      // wouldn't reach real payroll calculations for up to that long.
      await this.cache.invalidate(`payrollsettings:${organizationId}`);
    }

    return this.withSignedUrls(await this.findOrThrow(organizationId));
  }

  // The shift times and weekly-off days given while setting the organization up are the organization's first work
  // schedule: when there are none yet, one is created from them so the Work Schedules screen does not start empty and
  // the same details are not asked for again. An organization that already has schedules is left alone.
  private async ensureDefaultWorkSchedule(
    organizationId: string,
    prefs: Record<string, unknown>,
  ) {
    const start = prefs.defaultShiftStartTime;
    const end = prefs.defaultShiftEndTime;
    const time = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (typeof start !== 'string' || typeof end !== 'string') return;
    if (!time.test(start) || !time.test(end)) return;
    if (
      (await this.prisma.workSchedule.count({ where: { organizationId } })) > 0
    ) {
      return;
    }
    const minutes = (t: string) =>
      Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
    let length = minutes(end) - minutes(start);
    if (length <= 0) length += 24 * 60;
    if (length > 12 * 60) return; // longer than a shift may be; leave it for the admin to set up
    // The weekly-off days: as picked, else what the chosen work week means (Monday-Friday = Saturday and Sunday off).
    const byWorkWeek: Record<string, number[]> = {
      'monday-friday': [0, 6],
      'monday-saturday': [0],
      'sunday-thursday': [5, 6],
    };
    const weekend = Array.isArray(prefs.weekendDays)
      ? (prefs.weekendDays as unknown[]).filter(
          (d): d is number =>
            Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6,
        )
      : (byWorkWeek[String(prefs.defaultWorkWeek)] ?? [0]);
    // 2nd/4th Saturday style weeks: a day that is off only on some weeks of the month. It is never also an "always
    // worked" day (the schedule rejects that overlap), so it leaves the working days and becomes an alternate off.
    const alternateWeeklyOffs = (
      Array.isArray(prefs.alternateWeeklyOffs)
        ? (prefs.alternateWeeklyOffs as unknown[])
        : []
    ).filter(
      (a): a is { day: number; occurrences: number[] } =>
        isPlainObject(a) &&
        Number.isInteger(a.day) &&
        Array.isArray(a.occurrences) &&
        a.occurrences.length > 0,
    );
    const alternateDays = alternateWeeklyOffs.map((a) => a.day);
    const workingDays = [0, 1, 2, 3, 4, 5, 6].filter(
      (d) => !weekend.includes(d) && !alternateDays.includes(d),
    );
    if (workingDays.length === 0) return;
    // The schedule's break comes from the organization's Default Break. Not set yet = nothing to create from (it used
    // to invent 60 here, and 0 on the web side): the admin sets the break first.
    const rawBreak = prefs.defaultBreakMinutes;
    if (rawBreak === undefined || rawBreak === null || rawBreak === '') return;
    const breakMinutes = Number(rawBreak);
    if (!Number.isFinite(breakMinutes) || breakMinutes < 0) return;
    const created = await this.prisma.workSchedule.create({
      data: {
        organizationId,
        name: 'Default schedule',
        workingDays,
        startTime: start,
        endTime: end,
        // Whole minutes (the column is an integer, while the setting allows e.g. 1.5).
        breakMinutes: Math.round(breakMinutes),
        alternateWeeklyOffs,
      },
    });
    // The first schedule is the company default.
    const org = await this.prisma.organization.findUnique({ where: { id: organizationId }, select: { attendancePayrollPrefs: true, orgPayrollAttendancePrefs: true } });
    const own = prefsFromSchedule(created);
    await this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        attendancePayrollPrefs: { ...((org?.attendancePayrollPrefs ?? {}) as object), ...own },
        orgPayrollAttendancePrefs: { ...((org?.orgPayrollAttendancePrefs ?? {}) as object), ...own },
      },
    });
  }

  async completeSetup(organizationId: string, actorId: string) {
    const org = await this.findOrThrow(organizationId);

    const missing = REQUIRED_FOR_COMPLETION.filter((field) => {
      const value = (org as unknown as Record<string, unknown>)[field];
      return typeof value !== 'string' || !value.trim();
    });
    missing.push(...missingJsonRequirements(org));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Complete these required fields before finishing setup: ${missing.join(', ')}`,
      );
    }

    const error = validateOrgFields(org);
    if (error) throw new BadRequestException(error);

    await this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        isInitialized: true,
        initializedAt: new Date(),
        initializedById: actorId,
        // Setup is finished, so the wizard's saved position moves to the last step (it used to stay wherever the
        // admin last saved a section, e.g. step 4).
        setupStep: WIZARD_STEP_COUNT,
      },
    });

    await this.auditLogService.log({
      actorId,
      action: 'ORGANIZATION_SETUP_COMPLETED',
      module: AuditModule.ORGANIZATION,
      organizationId,
    });

    // Fire-and-forget confirmation email once the wizard is done — to the
    // admin who completed it, cc'ing every other active employee (same
    // "notify everyone" convention as the HR-events birthday/anniversary
    // mail). EmailService.send() never throws, so this can't fail
    // completeSetup itself.
    const activeUsers = await this.scopedPrisma.user.findMany({
      where: { organizationId, isActive: true },
      select: { id: true, name: true, email: true },
    });
    const actor = activeUsers.find((u) => u.id === actorId);
    if (actor) {
      const finalOrg = await this.findOrThrow(organizationId);
      const cc = activeUsers
        .map((u) => u.email)
        .filter((email) => email !== actor.email);
      const companyName = finalOrg.companyName || 'your organization';
      const fallbackHtml = setupCompleteEmailHtml({
        recipientName: actor.name,
        organizationName: companyName,
      });
      const rendered = await this.emailTemplatesService.renderOccasion(
        organizationId,
        'SETUP_COMPLETE',
        {
          employeeName: actor.name,
          companyName,
          loginUrl: `${frontendUrl()}/login`,
        },
        {
          subject: `Your ${companyName} HRMS Setup Is Complete`,
          html: fallbackHtml,
        },
      );
      await this.emailService.send({
        organizationId,
        to: actor.email,
        subject: rendered.subject,
        html: rendered.html,
        ...(cc.length && { cc }),
      });
    }

    return this.withSignedUrls(await this.findOrThrow(organizationId));
  }

  async resetSetup(organizationId: string, actorId: string) {
    await this.findOrThrow(organizationId);
    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { isInitialized: false },
    });

    await this.auditLogService.log({
      actorId,
      action: 'ORGANIZATION_SETUP_RESET',
      module: AuditModule.ORGANIZATION,
      organizationId,
    });

    return this.withSignedUrls(await this.findOrThrow(organizationId));
  }

  // Generates (or rotates) this org's own Face API webhook key — replaces
  // the old single process-wide FACE_API_KEY env var that authenticated
  // every organization's webhook with one shared secret (a cross-tenant
  // forgery vector: anyone holding it could punch attendance for ANY org
  // by setting an arbitrary organizationId in the payload). Shown once in
  // the response, same "never shown again" pattern as a generated employee
  // password — only its SHA-256 hash is stored (same convention as
  // resetPasswordToken/refresh tokens), so the plain value isn't
  // retrievable afterwards, only regenerable.
  async regenerateFaceApiKey(organizationId: string, actorId: string) {
    await this.findOrThrow(organizationId);
    const key = crypto.randomBytes(24).toString('base64url');
    const keyHash = crypto.createHash('sha256').update(key).digest('hex');
    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { faceApiKeyHash: keyHash },
    });

    await this.auditLogService.log({
      actorId,
      action: 'ORGANIZATION_FACE_API_KEY_REGENERATED',
      module: AuditModule.ORGANIZATION,
      organizationId,
    });

    return { faceApiKey: key };
  }

  async previewDocumentNumber(organizationId: string, type: string) {
    const org = await this.findOrThrow(organizationId);
    const numbering = org.documentNumbering as unknown as Record<
      string,
      DocumentNumberingEntry
    >;
    const entry = numbering[type];
    if (!entry) {
      throw new BadRequestException(`Unknown document type: ${type}`);
    }
    // A sample employee ID for {EMPID}: the next one the employee-ID format would issue.
    const empEntry = numbering.employeeId;
    const sample = empEntry ? previewDocumentNumber(empEntry) : 'EMP-00001';
    return { preview: previewDocumentNumber(entry, sample, 'SAMPLE') };
  }
}

// Hardcoded fallback for the SETUP_COMPLETE email, used only when the org has no active
// SETUP_COMPLETE template — same content as the seeded default, composed from the shared
// email-layout components (the branded shell, footer and preheader are added by
// EmailTemplatesService.renderOccasion, not here).
function setupCompleteEmailHtml(params: {
  recipientName: string;
  organizationName: string;
}): string {
  const loginUrl = `${frontendUrl()}/login`;
  return emailBody({
    category: 'Account & Access',
    title: "You're all set",
    blocks: [
      paragraph(`Hi ${params.recipientName},`),
      paragraph(
        `Setup for ${params.organizationName} is complete — the HRMS is ready to use. Log in to your account and start managing your workforce from one place.`,
      ),
      notice(
        '<strong>Setup complete.</strong> Your organization is ready to use HRMS.',
        'success',
      ),
      paragraph('<strong>You can now:</strong>'),
      checkList([
        'Add and manage employees',
        'Manage attendance',
        'Manage leave',
        'Process payroll',
        'Configure HRMS settings',
        'Access workforce information and reports',
      ]),
      button(loginUrl, 'Log in to HRMS'),
    ],
  });
}
