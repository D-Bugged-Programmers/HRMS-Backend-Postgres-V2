// Purpose: Type/shape and range validation for PATCH /organizations/settings/:section bodies, plus the
// deep-merge used to apply partial JSON-blob updates.
// Responsibilities: Rejects wrong-typed values with a field-level 400 before they can reach Prisma (which
// would otherwise throw an unhandled 500, or — for a JSON column like documentNumbering — silently accept a
// bare string and permanently corrupt the org's config). Normalizes numeric-string inputs to numbers.
// Important: validation only looks at the keys actually present in the incoming body — legacy stored data
// is never re-validated on an unrelated save.
import { EVENT_LETTER_KEYS } from '../letters/auto-letter';
import { attendanceRulesProblem } from '../attendance/attendance-rules';
import { isValidIndianMobile } from '../common/indian-mobile';
import { BadRequestException } from '@nestjs/common';
import { isIanaTimeZone } from '../common/is-iana-timezone.validator';
import { SUPPORTED_STATES, isSupportedState } from '../common/indian-states';
import { NEGATIVE_BALANCE_MODES } from './org-leave-switches';
import { sanitizeRuleSetPolicy } from '../overtime/overtime-rule-sets';
import { BODY_FONTS, HEADING_FONTS, isBodyFont, isHeadingFont } from './brand-fonts';
import { DATE_PATTERN_TOKEN } from './document-numbering';

// Number of Setup Wizard steps (frontend/src/components/organization/
// steps.js ORG_STEPS) — setupStep is 1-based and the wizard clamps it to
// this count itself.
export const WIZARD_STEP_COUNT = 7;

type FieldKind =
  | 'string' // nullable string column
  | 'requiredString' // non-nullable string column (null would 500 in Prisma)
  | 'fileUrl' // branding/seal URL — string or null, resolved separately
  | 'boolean'
  | 'number' // plain Int column (not nested inside a JSON blob)
  | 'object' // JSON column holding a plain object — deep-merged on write
  | 'array'; // JSON column holding an array — replaced wholesale

// Expected kind for every field that appears in SECTION_FIELDS.
export const FIELD_KINDS: Record<string, FieldKind> = {
  companyName: 'string',
  legalName: 'string',
  tagline: 'string',
  description: 'string',
  companyLogoUrl: 'fileUrl',
  assetMeta: 'object',
  gstin: 'string',
  pan: 'string',
  tan: 'string',
  cin: 'string',
  registrationNumber: 'string',
  lin: 'string',
  msmeRegistrationNumber: 'string',
  epfoEstablishmentCode: 'string',
  esicEmployerCode: 'string',
  ptRegistrationNumber: 'string',
  labourLicenseNumber: 'string',
  registeredAddress: 'string',
  corporateAddress: 'string',
  city: 'string',
  state: 'string',
  country: 'requiredString',
  pincode: 'string',
  phone: 'string',
  mobile: 'string',
  contactEmail: 'string',
  website: 'string',
  primaryColor: 'requiredString',
  secondaryColor: 'requiredString',
  headingFont: 'string',
  bodyFont: 'string',
  faviconUrl: 'fileUrl',
  reportLogoUrl: 'fileUrl',
  letterHeaderUrl: 'fileUrl',
  letterFooterUrl: 'fileUrl',
  emailLogoUrl: 'fileUrl',
  watermarkLogo: 'boolean',
  signatories: 'array',
  sealUrl: 'fileUrl',
  policies: 'object',
  orgPayrollAttendancePrefs: 'object',
  documentNumbering: 'object',
  customEmployeeTypes: 'array',
  enableWFH: 'boolean',
  enableCompOff: 'boolean',
  wfhAutoApproveIfNoAction: 'boolean',
  wfhAutoApproveHours: 'number',
  wfhOverdueAction: 'requiredString',
  regularizationAutoApproveIfNoAction: 'boolean',
  regularizationAutoApproveHours: 'number',
  regularizationWindowDays: 'number',
  regularizationMonthlyLimit: 'number',
  regularizationResubmitLimit: 'number',
};

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype
  );
}

// Recursive merge: plain objects merge key-by-key; arrays, primitives and
// null in `patch` replace whatever was there (so a client can still clear
// a key by sending null, and an array like weekendDays is set exactly).
export function deepMerge(
  base: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    out[key] =
      isPlainObject(value) && isPlainObject(out[key])
        ? deepMerge(out[key], value)
        : value;
  }
  return out;
}

function bad(message: string): never {
  throw new BadRequestException(message);
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

interface NumberRule {
  min?: number;
  max?: number;
  integer?: boolean;
  // '' / null accepted as "unset" (optional frontend inputs send '' when
  // cleared).
  allowEmpty?: boolean;
}

// Validates obj[key] if present; numeric strings are normalized to numbers
// in place.
function checkNumber(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  rule: NumberRule,
) {
  if (!(key in obj)) return;
  const raw = obj[key];
  if (raw === undefined) return;
  if (raw === null || raw === '') {
    // A blank optional number is stored as NULL ("not set"), never as an empty string.
    if (rule.allowEmpty) {
      obj[key] = null;
      return;
    }
    bad(`${path} is required and must be a number.`);
  }
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN;
  if (!Number.isFinite(n)) bad(`${path} must be a number.`);
  if (rule.integer && !Number.isInteger(n)) {
    bad(`${path} must be a whole number.`);
  }
  if (rule.min !== undefined && n < rule.min) {
    bad(`${path} must be at least ${rule.min}.`);
  }
  if (rule.max !== undefined && n > rule.max) {
    bad(`${path} must be at most ${rule.max}.`);
  }
  obj[key] = n;
}

function checkTime(obj: Record<string, unknown>, key: string, path: string) {
  if (!(key in obj) || obj[key] === undefined) return;
  const v = obj[key];
  if (typeof v !== 'string' || !HHMM.test(v)) {
    bad(`${path} must be a time of day in HH:mm format (00:00-23:59).`);
  }
}

// The product is for India only: one country, one time zone, one currency, +91 phone numbers.
export const INDIA_COUNTRY = 'India';
export const INDIA_TIMEZONE = 'Asia/Kolkata';
export const INDIA_CURRENCY = 'INR';

// Phone numbers are Indian mobile numbers: 10 digits starting 6-9, optionally with +91 (see common/indian-mobile.ts).
export function assertIndianPhone(field: string, value: unknown): void {
  if (typeof value !== 'string' || value.trim() === '') return;
  if (!isValidIndianMobile(value)) {
    if (/^\+(?!\s*91)/.test(value.trim())) {
      bad(`${field} must be an Indian number (+91) — only India is supported.`);
    }
    bad(
      `${field} must be a 10-digit Indian mobile number starting with 6, 7, 8 or 9 (optionally with +91).`,
    );
  }
}

function validatePolicies(p: Record<string, unknown>) {
  // A month (1-12), or 'FY' = the same as the financial year (see holidays/holiday-year.ts).
  if (p.holidayYearStartMonth !== 'FY') checkNumber(p, 'holidayYearStartMonth', 'policies.holidayYearStartMonth', { min: 1, max: 12, integer: true });
  checkNumber(
    p,
    'financialYearStartMonth',
    'policies.financialYearStartMonth',
    {
      min: 1,
      max: 12,
      integer: true,
    },
  );
  checkNumber(p, 'defaultNoticeDays', 'policies.defaultNoticeDays', {
    min: 0,
    max: 365,
    integer: true,
  });
  // Default probation length in months (joining date + this = the probation end date). Blank = 6.
  checkNumber(p, 'defaultProbationMonths', 'policies.defaultProbationMonths', {
    min: 1,
    max: 24,
    integer: true,
    allowEmpty: true,
  });
  // Work From Home days an employee may have per month - shown on the profile as "used / allowed". Blank = no limit.
  checkNumber(p, 'wfhDaysPerMonth', 'policies.wfhDaysPerMonth', {
    min: 0,
    max: 31,
    integer: true,
    allowEmpty: true,
  });
  // Leave Freeze: after this day of the month, leave dated in the month before is closed to employees and managers (so
  // payroll for that month reads settled figures). Blank = no freeze.
  checkNumber(p, 'leaveFreezeDay', 'policies.leaveFreezeDay', {
    min: 1,
    max: 28,
    integer: true,
    allowEmpty: true,
  });
  // Days after a leave starts that the employee can still cancel it themselves (0 = only before it starts).
  checkNumber(p, 'leaveCancelWindowDays', 'policies.leaveCancelWindowDays', {
    min: 0,
    max: 90,
    integer: true,
    allowEmpty: true,
  });
  // Days after a leave is approved that the employee can still cancel it themselves (blank = no limit from approval).
  checkNumber(p, 'leaveCancelAfterApprovalDays', 'policies.leaveCancelAfterApprovalDays', {
    min: 0,
    max: 365,
    integer: true,
    allowEmpty: true,
  });
  const ALLOWED_DATE_FORMATS = ['DD-MM-YYYY', 'MM-DD-YYYY', 'YYYY-MM-DD'];
  if (
    typeof p.dateFormat === 'string' &&
    !ALLOWED_DATE_FORMATS.includes(p.dateFormat)
  ) {
    bad(
      `policies.dateFormat must be one of ${ALLOWED_DATE_FORMATS.join(', ')}.`,
    );
  }
  if (
    typeof p.timeFormat === 'string' &&
    !['12', '24'].includes(p.timeFormat)
  ) {
    bad('policies.timeFormat must be "12" or "24".');
  }
  if (p.timezone !== undefined && !isIanaTimeZone(p.timezone)) {
    bad('timezone must be a valid IANA timezone (e.g. Asia/Kolkata).');
  }
  // India only: one time zone (IST) and one currency.
  if (p.timezone !== undefined && p.timezone !== INDIA_TIMEZONE) {
    bad(`timezone must be ${INDIA_TIMEZONE} — only India is supported.`);
  }
  if (
    p.currency !== undefined &&
    p.currency !== null &&
    p.currency !== INDIA_CURRENCY
  ) {
    bad(`currency must be ${INDIA_CURRENCY} — only India is supported.`);
  }
  for (const key of [
    'currency',
    'currencySymbol',
    'dateFormat',
    'timeFormat',
    'language',
  ]) {
    const v = p[key];
    if (v !== undefined && v !== null && typeof v !== 'string') {
      bad(`policies.${key} must be a string.`);
    }
  }
  // The company account salaries are paid from (goes into the bank file as the debit account; same-bank payments become
  // IFT). Both optional.
  const debitAccount = p.salaryDebitAccountNumber;
  if (
    debitAccount !== undefined &&
    debitAccount !== null &&
    debitAccount !== '' &&
    !(
      typeof debitAccount === 'string' && /^\d{9,18}$/.test(debitAccount.trim())
    )
  ) {
    bad('policies.salaryDebitAccountNumber must be 9 to 18 digits.');
  }
  const debitIfsc = p.salaryDebitAccountIfsc;
  if (
    debitIfsc !== undefined &&
    debitIfsc !== null &&
    debitIfsc !== '' &&
    !(
      typeof debitIfsc === 'string' &&
      /^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(debitIfsc.trim())
    )
  ) {
    bad('policies.salaryDebitAccountIfsc must look like HDFC0001234.');
  }
  for (const key of [
    'autoCarryForwardEnabled',
    'allowCarryForward',
    'allowLeaveEncashment',
    'allowNegativeLeaveBalance',
    'autoPrepareFnf',
    'autoCompleteExit',
    'autoConfirmProbation',
    'autoApproveOvertime',
    'autoApproveCompOff',
    'autoApproveReimbursement',
  ]) {
    if (p[key] !== undefined && typeof p[key] !== 'boolean') {
      bad(`policies.${key} must be true or false.`);
    }
  }
  if (p.sessionIdleMinutes !== undefined && (typeof p.sessionIdleMinutes !== 'number' || !Number.isInteger(p.sessionIdleMinutes) || (p.sessionIdleMinutes !== 0 && (p.sessionIdleMinutes < 15 || p.sessionIdleMinutes > 1440)))) {
    bad('policies.sessionIdleMinutes must be 0 (never) or between 15 and 1440.');
  }
  if (p.sessionMaxHours !== undefined && (typeof p.sessionMaxHours !== 'number' || !Number.isInteger(p.sessionMaxHours) || p.sessionMaxHours < 0 || p.sessionMaxHours > 720)) {
    bad('policies.sessionMaxHours must be 0 (no limit) or between 1 and 720.');
  }
  for (const key of [
    'autoApproveOvertimeMonthlyCapHours',
    'autoApproveCompOffMaxDays',
    'autoApproveReimbursementMaxAmount',
  ]) {
    if (p[key] !== undefined && p[key] !== null && (typeof p[key] !== 'number' || !Number.isFinite(p[key]) || (p[key]) < 0)) {
      bad(`policies.${key} must be a number of 0 or more.`);
    }
  }
  if (p.loginMethod !== undefined && !['EMAIL', 'EMAIL_OR_ID', 'ID_ONLY'].includes(p.loginMethod as string)) {
    bad('policies.loginMethod must be EMAIL, EMAIL_OR_ID or ID_ONLY.');
  }
  if (p.allowNoEmail !== undefined && typeof p.allowNoEmail !== 'boolean') bad('policies.allowNoEmail must be true or false.');
  if (p.allowNoEmail === true && p.loginMethod === 'EMAIL') {
    bad('People without an email cannot sign in with an email. Choose "Email or employee ID" or "Employee ID only", or switch "People may have no email" off.');
  }
  if (p.eventLettersEnabled !== undefined && typeof p.eventLettersEnabled !== 'boolean') bad('policies.eventLettersEnabled must be true or false.');
  if (p.eventLetters !== undefined) {
    const e = p.eventLetters;
    if (!e || typeof e !== 'object' || Array.isArray(e)) bad('policies.eventLetters must be an object.');
    else {
      for (const [k, v] of Object.entries(e as Record<string, unknown>)) {
        if (!(EVENT_LETTER_KEYS as string[]).includes(k)) bad(`policies.eventLetters.${k} is not a letter that follows an event.`);
        else if (!['off', 'review', 'send'].includes(v as string)) bad(`policies.eventLetters.${k} must be off, review or send.`);
      }
    }
  }
  if (p.escalationDays !== undefined) {
    const kinds = ['LEAVE', 'REGULARIZATION', 'WFH', 'OVERTIME', 'COMP_OFF', 'REIMBURSEMENT', 'LOAN', 'ENCASHMENT', 'RESIGNATION'];
    const e = p.escalationDays;
    if (!e || typeof e !== 'object' || Array.isArray(e)) bad('policies.escalationDays must be an object.');
    else {
      for (const [k, v] of Object.entries(e as Record<string, unknown>)) {
        if (!kinds.includes(k)) bad(`policies.escalationDays.${k} is not a request type.`);
        else if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 60) bad(`policies.escalationDays.${k} must be a whole number of days from 0 (never) to 60.`);
      }
    }
  }
  if (
    p.negativeLeaveBalanceMode !== undefined &&
    !(NEGATIVE_BALANCE_MODES as readonly unknown[]).includes(
      p.negativeLeaveBalanceMode,
    )
  ) {
    bad(
      `policies.negativeLeaveBalanceMode must be one of ${NEGATIVE_BALANCE_MODES.join(', ')}.`,
    );
  }
  if (p.leaveEncashmentBasis !== undefined && p.leaveEncashmentBasis !== 'BASIC' && p.leaveEncashmentBasis !== 'GROSS') {
    bad('policies.leaveEncashmentBasis must be BASIC or GROSS.');
  }
}

function validateAttendancePrefs(p: Record<string, unknown>) {
  const path = (k: string) => `orgPayrollAttendancePrefs.${k}`;
  checkTime(p, 'defaultShiftStartTime', path('defaultShiftStartTime'));
  checkTime(p, 'defaultShiftEndTime', path('defaultShiftEndTime'));
  for (const k of [
    'defaultLateInThresholdMinutes',
    'defaultEarlyOutThresholdMinutes',
  ]) {
    checkNumber(p, k, path(k), { min: 0 });
  }
  // The break is mandatory and cannot be 0: the attendance engine takes it off the worked time before comparing with
  // the Present / Half-Day minimums (and before weekend / holiday work becomes overtime), so an unset or zero break
  // would count the whole day, lunch included.
  checkNumber(p, 'defaultBreakMinutes', path('defaultBreakMinutes'), {
    min: 1,
  });
  for (const k of [
    'defaultMinHoursForPresent',
    'defaultMinHoursForHalfDay',
    'defaultWorkingHoursPerDay',
  ]) {
    checkNumber(p, k, path(k), { min: 0, max: 24 });
  }
  if (p.weekendDays !== undefined) {
    const w = p.weekendDays;
    if (
      !Array.isArray(w) ||
      !w.every(
        (d) => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6,
      )
    ) {
      bad(
        `${path('weekendDays')} must be an array of day numbers 0 (Sunday) to 6 (Saturday).`,
      );
    }
  }
  if (p.alternateWeeklyOffs !== undefined) {
    const alt = p.alternateWeeklyOffs;
    const wellFormed =
      Array.isArray(alt) &&
      alt.every(
        (a) =>
          isPlainObject(a) &&
          typeof a.day === 'number' &&
          Number.isInteger(a.day) &&
          a.day >= 0 &&
          a.day <= 6 &&
          Array.isArray(a.occurrences) &&
          a.occurrences.length > 0 &&
          a.occurrences.every(
            (o: unknown) =>
              typeof o === 'number' && Number.isInteger(o) && o >= 1 && o <= 5,
          ),
      );
    if (!wellFormed) {
      bad(
        `${path('alternateWeeklyOffs')} must be a list of { day: 0-6, occurrences: [1-5, ...] } (for example 2nd and 4th Saturday: { day: 6, occurrences: [2, 4] }).`,
      );
    }
    const days = (alt as { day: number }[]).map((a) => a.day);
    if (new Set(days).size !== days.length) {
      bad(`${path('alternateWeeklyOffs')} lists the same day more than once.`);
    }
  }
  if (p.stillCheckedInReminder !== undefined) {
    const c = p.stillCheckedInReminder;
    if (!isPlainObject(c)) {
      bad(`${path('stillCheckedInReminder')} must be an object.`);
    } else {
      if (c.enabled !== undefined && typeof c.enabled !== 'boolean') {
        bad(`${path('stillCheckedInReminder')}.enabled must be true or false.`);
      }
      checkNumber(
        c,
        'minutesAfter',
        `${path('stillCheckedInReminder')}.minutesAfter`,
        { min: 5, max: 240, integer: true },
      );
    }
  }
  if (p.absenceSandwich !== undefined) {
    const c = p.absenceSandwich;
    if (!isPlainObject(c)) {
      bad(`${path('absenceSandwich')} must be an object.`);
    } else {
      for (const k of ['weeklyOffs', 'holidays'] as const) {
        if (c[k] !== undefined && typeof c[k] !== 'boolean') {
          bad(`${path('absenceSandwich')}.${k} must be true or false.`);
        }
      }
    }
  }
  for (const key of ['checkInReminder', 'checkOutReminder'] as const) {
    if (p[key] === undefined) continue;
    const c = p[key];
    if (!isPlainObject(c)) {
      bad(`${path(key)} must be an object.`);
    } else {
      if (c.enabled !== undefined && typeof c.enabled !== 'boolean') {
        bad(`${path(key)}.enabled must be true or false.`);
      }
      checkNumber(c, 'minutesBefore', `${path(key)}.minutesBefore`, {
        min: 5,
        max: 120,
        integer: true,
      });
    }
  }
  // The company's attendance rules (regularization, late-mark deduction, late arrival cut-off, alerts).
  if (p.attendanceRules !== undefined) {
    const problem = attendanceRulesProblem(p.attendanceRules);
    if (problem) bad(`${path('attendanceRules')}: ${problem}`);
  }
  if (p.overtimePolicy !== undefined) {
    const o = p.overtimePolicy;
    if (!isPlainObject(o)) {
      bad(`${path('overtimePolicy')} must be an object.`);
    } else {
      const op = (k: string) => `${path('overtimePolicy')}.${k}`;
      checkNumber(o, 'minMinutes', op('minMinutes'), {
        min: 0,
        max: 240,
        integer: true,
      });
      checkNumber(o, 'minWorkedHours', op('minWorkedHours'), {
        min: 0.5,
        max: 24,
        allowEmpty: true,
      });
      checkNumber(o, 'maxHoursPerDay', op('maxHoursPerDay'), {
        min: 0.25,
        max: 24,
        allowEmpty: true,
      });
      checkNumber(o, 'approverMaxHoursPerDay', op('approverMaxHoursPerDay'), {
        min: 0.25,
        max: 24,
        allowEmpty: true,
      });
      checkNumber(o, 'maxHoursPerMonth', op('maxHoursPerMonth'), {
        min: 0.25,
        max: 744,
        allowEmpty: true,
      });
      checkNumber(o, 'claimWithinDays', op('claimWithinDays'), {
        min: 1,
        max: 90,
        integer: true,
        allowEmpty: true,
      });
      if (
        o.roundingMinutes !== undefined &&
        ![0, 15, 30, 60].includes(o.roundingMinutes as number)
      ) {
        bad(`${op('roundingMinutes')} must be 0, 15, 30 or 60.`);
      }
      const oneOf = (k: string, allowed: string[]) => {
        if (o[k] !== undefined && !allowed.includes(o[k] as string)) {
          bad(`${op(k)} must be one of ${allowed.join(', ')}.`);
        }
      };
      oneOf('roundingMode', ['DOWN', 'NEAREST', 'UP']);
      oneOf('capMode', ['BLOCK', 'WARN']);
      oneOf('creationMode', ['BOTH', 'SELF', 'AUTO']);
      try {
        sanitizeRuleSetPolicy(o);
      } catch (e) {
        bad(`${path('overtimePolicy')}: ${(e as Error).message}`);
      }
    }
  }
  if (
    p.requireSelfieForPunch !== undefined &&
    typeof p.requireSelfieForPunch !== 'boolean'
  ) {
    bad(`${path('requireSelfieForPunch')} must be true or false.`);
  }
  if (
    p.locationMode !== undefined &&
    !['ENFORCED', 'RECORD_ONLY', 'NOT_NEEDED'].includes(
      p.locationMode as string,
    )
  ) {
    bad(`${path('locationMode')} must be ENFORCED, RECORD_ONLY or NOT_NEEDED.`);
  }
  if (
    p.attendanceMethod !== undefined &&
    !['MOBILE', 'BIOMETRIC', 'BOTH'].includes(p.attendanceMethod as string)
  ) {
    bad(`${path('attendanceMethod')} must be MOBILE, BIOMETRIC or BOTH.`);
  }
  if (
    p.notifySalaryRevision !== undefined &&
    typeof p.notifySalaryRevision !== 'boolean'
  ) {
    bad(`${path('notifySalaryRevision')} must be true or false.`);
  }
  if (p.enableOvertime !== undefined && typeof p.enableOvertime !== 'boolean') {
    bad(`${path('enableOvertime')} must be true or false.`);
  }
}

const NUMBERING_TOKENS =
  /^(YYYYMM|DD-MM-YYYY|YYYY-MM-DD|YYYY-DD-MM|DD\/MM\/YYYY|DD_MM_YYYY|MM_YYYY|MONTH_YYYY|MON_YYYY|YYYY|MONTH|MON|MM|DD|EMPID|EMPNAME|FIRSTNAME|\d+)$/;

// The tokens that name the employee. A number without a running counter must carry one of them, since that is then what
// tells two documents apart.
const EMPLOYEE_TOKENS = ['EMPID', 'EMPNAME', 'FIRSTNAME'];

function validateDocumentNumbering(n: Record<string, unknown>) {
  for (const [type, entry] of Object.entries(n)) {
    if (!isPlainObject(entry)) {
      bad(`documentNumbering.${type} must be an object.`);
    }
    const where = `documentNumbering.${type}`;
    if (entry.format !== undefined) {
      if (typeof entry.format !== 'string' || !entry.format.trim()) {
        bad(`${where}.format must be a non-empty string.`);
      }
      const format = entry.format;
      if (format.length > 60)
        bad(`${where}.format can be at most 60 characters.`);
      // Every {token} must be a known one, and exactly one must be the running counter ({00001}) - without it every
      // document would get the same number.
      const tokens = [...format.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
      if (tokens.some((t) => !NUMBERING_TOKENS.test(t) && !DATE_PATTERN_TOKEN.test(t))) {
        bad(
          `${where}.format has an unknown {token}. Use {YYYY}, {MM}, {DD}, {MON} (Jan), {MONTH} (January), {YYYYMM}, {MM_YYYY}, {MON_YYYY}, {MONTH_YYYY}, {DD_MM_YYYY}, {DD-MM-YYYY}, {YYYY-MM-DD}, {YYYY-DD-MM}, {DD/MM/YYYY}, {EMPID}, {EMPNAME}, {FIRSTNAME}, or your own date layout made of DD, MM, YYYY, YY, MON and MONTH (for example {DD.MM.YY} or {MM-DD-YYYY}), and one counter like {00001}.`,
        );
      }
      // {EMPID} carries an employee's ID into a document number; the employee ID's own format cannot contain it.
      if (
        type === 'employeeId' &&
        tokens.some((t) => EMPLOYEE_TOKENS.includes(t))
      ) {
        bad(
          `${where}.format cannot contain {EMPID}, {EMPNAME} or {FIRSTNAME}.`,
        );
      }
      // At most one running number. A format may leave it out ("None") only when it carries the Employee ID, which is
      // then what tells two documents apart; the Employee ID's own format always needs it (it is the sequence itself).
      const counters = tokens.filter((t) => /^\d+$/.test(t)).length;
      if (counters > 1) {
        bad(`${where}.format can contain only one counter such as {00001}.`);
      }
      if (counters === 0) {
        if (type === 'employeeId') {
          bad(`${where}.format must contain a counter such as {00001}.`);
        }
        if (!tokens.some((t) => EMPLOYEE_TOKENS.includes(t))) {
          bad(
            `${where}.format needs a counter such as {00001} or the employee ({EMPID}, {EMPNAME} or {FIRSTNAME}), otherwise two documents would get the same number.`,
          );
        }
      }
      if (/[{}]/.test(format.replace(/\{[^}]*\}/g, ''))) {
        bad(`${where}.format has an unmatched brace.`);
      }
      if (!/^[A-Za-z0-9\-_/. {}]+$/.test(format)) {
        bad(
          `${where}.format may only contain letters, digits, - _ / . spaces and {tokens}.`,
        );
      }
    }
    if (
      entry.resetRule !== undefined &&
      !['never', 'monthly', 'yearly'].includes(entry.resetRule as string)
    ) {
      bad(`${where}.resetRule must be never, monthly or yearly.`);
    }
    if (entry.counter !== undefined) {
      const c = entry.counter;
      if (
        typeof c !== 'number' ||
        !Number.isInteger(c) ||
        c < 0 ||
        c > 999999999
      ) {
        bad(`${where}.counter must be a whole number from 0 to 999999999.`);
      }
    }
    if (
      entry.label !== undefined &&
      (typeof entry.label !== 'string' ||
        entry.label.length > 100 ||
        /[<>]/.test(entry.label))
    ) {
      bad(`${where}.label must be plain text of at most 100 characters.`);
    }
  }
}

function validateSignatories(list: Record<string, unknown>[]) {
  if (list.length > 10) bad('signatories can have at most 10 entries.');
  list.forEach((sig, i) => {
    const at = `signatories[${i + 1}]`;
    const name = typeof sig.name === 'string' ? sig.name.trim() : '';
    if (!name) bad(`${at}.name is required.`);
    if (name.length > 100 || /[<>]/.test(name)) {
      bad(`${at}.name must be plain text of at most 100 characters.`);
    }
    const designation = sig.designation;
    if (
      designation !== undefined &&
      designation !== null &&
      (typeof designation !== 'string' ||
        designation.length > 100 ||
        /[<>]/.test(designation))
    ) {
      bad(`${at}.designation must be plain text of at most 100 characters.`);
    }
    const url = sig.signatureUrl;
    // A signature image is one of the organization's own uploaded files - never an address on someone else's server.
    if (
      url !== undefined &&
      url !== null &&
      (typeof url !== 'string' ||
        /^[a-z][a-z0-9+.-]*:/i.test(url) ||
        url.startsWith('//') ||
        url.includes('..'))
    ) {
      bad(`${at}.signatureUrl must be an image uploaded to this organization.`);
    }
  });
  if (
    list.length > 0 &&
    list.filter((s) => s.isPrimary === true).length !== 1
  ) {
    bad('Exactly one signatory must be marked as the primary signatory.');
  }
}

// Throws BadRequestException on the first type/shape/range problem in
// `data` (already filtered to the section's whitelisted fields). Mutates
// numeric-string values into numbers.
export function validateSectionData(data: Record<string, unknown>) {
  for (const [field, value] of Object.entries(data)) {
    const kind = FIELD_KINDS[field];
    if (!kind || value === undefined) continue;
    switch (kind) {
      case 'string':
      case 'fileUrl':
        if (value !== null && typeof value !== 'string') {
          bad(`${field} must be a string.`);
        }
        break;
      case 'requiredString':
        if (typeof value !== 'string') bad(`${field} must be a string.`);
        break;
      case 'boolean':
        if (typeof value !== 'boolean') bad(`${field} must be true or false.`);
        break;
      case 'object':
        if (!isPlainObject(value)) bad(`${field} must be an object.`);
        break;
      case 'array':
        if (!Array.isArray(value)) bad(`${field} must be an array.`);
        break;
      case 'number':
        // Range-checked below via checkNumber, which also normalizes a
        // numeric string in place — nothing to do here.
        break;
    }
  }

  if (
    typeof data.country === 'string' &&
    data.country.trim() !== INDIA_COUNTRY
  ) {
    bad(`country must be ${INDIA_COUNTRY} — only India is supported.`);
  }
  for (const field of ['phone', 'mobile'])
    assertIndianPhone(field, data[field]);
  // This phase serves Maharashtra only. Blank is allowed (not filled in yet); anything else must be supported.
  if (
    typeof data.state === 'string' &&
    data.state.trim() !== '' &&
    !isSupportedState(data.state.trim())
  ) {
    bad(
      `state must be ${SUPPORTED_STATES.join(' / ')} — the product is currently configured for Maharashtra only.`,
    );
  }

  if (data.wfhOverdueAction !== undefined && !['NONE', 'ESCALATE', 'EXPIRE'].includes(String(data.wfhOverdueAction))) {
    bad('wfhOverdueAction must be NONE, ESCALATE or EXPIRE.');
  }
  for (const field of [
    'wfhAutoApproveHours',
    'regularizationAutoApproveHours',
  ]) {
    checkNumber(data, field, field, { min: 1, max: 720, integer: true });
  }
  // How many days back a regularization may go: a month at most, so it stays inside a payroll cut-off.
  checkNumber(data, 'regularizationWindowDays', 'regularizationWindowDays', {
    min: 1,
    max: 31,
    integer: true,
  });
  // Blank = no limit. Requests per month per employee, and re-sends of a rejected date.
  checkNumber(
    data,
    'regularizationMonthlyLimit',
    'regularizationMonthlyLimit',
    {
      min: 1,
      max: 31,
      integer: true,
      allowEmpty: true,
    },
  );
  checkNumber(
    data,
    'regularizationResubmitLimit',
    'regularizationResubmitLimit',
    {
      min: 1,
      max: 20,
      integer: true,
      allowEmpty: true,
    },
  );

  if (data.headingFont !== undefined && data.headingFont !== '' && !isHeadingFont(data.headingFont)) {
    bad('headingFont must be one of: ' + HEADING_FONTS.join(', ') + '.');
  }
  if (data.bodyFont !== undefined && data.bodyFont !== '' && !isBodyFont(data.bodyFont)) {
    bad('bodyFont must be one of: ' + BODY_FONTS.join(', ') + '.');
  }
  for (const field of ['primaryColor', 'secondaryColor']) {
    const v = data[field];
    if (typeof v === 'string' && !HEX_COLOR.test(v)) {
      bad(`${field} must be a hex color (e.g. #0646b8).`);
    }
  }
  if (Array.isArray(data.signatories)) {
    if (!data.signatories.every(isPlainObject)) {
      bad('signatories must be an array of objects.');
    }
    validateSignatories(data.signatories);
  }
  if (isPlainObject(data.policies)) validatePolicies(data.policies);
  if (isPlainObject(data.orgPayrollAttendancePrefs)) {
    validateAttendancePrefs(data.orgPayrollAttendancePrefs);
  }
  if (isPlainObject(data.documentNumbering)) {
    validateDocumentNumbering(data.documentNumbering);
  }
}

export function validateSetupStep(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > WIZARD_STEP_COUNT
  ) {
    bad(`setupStep must be a whole number from 1 to ${WIZARD_STEP_COUNT}.`);
  }
  return value;
}
