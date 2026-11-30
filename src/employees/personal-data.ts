import { isValidIndianMobile } from '../common/indian-mobile';
import { statutoryDefaultsForType } from '../payroll/employee-type-statutory';
import { BadRequestException } from '@nestjs/common';
import { isKeyAllowedForOrg, signFileToken } from '../files/file-token';
import { isValidCalendarDateString } from '../common/is-valid-calendar-date.validator';

// Format checks for the identifier fields inside personalData — these were
// previously free-text with no validation at all (any string, any length,
// any characters), unlike every other structured field in this codebase.
// Each pattern is the standard published format for that document; a blank
// value is always allowed since none of these fields are mandatory.
const IDENTIFIER_PATTERNS: Record<
  string,
  { pattern: RegExp; label: string; example: string }
> = {
  panNumber: {
    pattern: /^[A-Z]{5}[0-9]{4}[A-Z]$/,
    label: 'PAN',
    example: 'ABCDE1234F',
  },
  // Stored/displayed with spaces (see Profile.tsx's "1234 5678 9012"
  // placeholder) — spaces are stripped before matching, not persisted
  // differently, since the merge below writes back whatever the caller
  // sent verbatim once it passes validation.
  aadharNumber: {
    pattern: /^[2-9][0-9]{11}$/,
    label: 'Aadhaar number',
    example: '234567890123',
  },
  uanNumber: {
    pattern: /^[0-9]{12}$/,
    label: 'UAN',
    example: '123456789012',
  },
  // Salary is transferred to these — a typo here sends pay to the wrong place, so the standard formats apply.
  bankIFSC: {
    pattern: /^[A-Z]{4}0[A-Z0-9]{6}$/,
    label: 'IFSC code',
    example: 'HDFC0001234',
  },
  bankAccountNo: {
    pattern: /^[0-9]{9,18}$/,
    label: 'bank account number',
    example: '123456789012',
  },
  // EPFO member account: region (2 letters) / office (3 letters) / establishment (7 digits) / extension (3 digits) /
  // account (7 digits), written with or without the slashes.
  pfNumber: {
    pattern: /^[A-Z]{2}\/?[A-Z]{2,3}\/?[0-9]{7}\/?[0-9]{3}\/?[0-9]{7}$/,
    label: 'PF number',
    example: 'MH/BAN/1234567/000/0001234',
  },
  // NPS Permanent Retirement Account Number: 12 digits.
  pranNumber: {
    pattern: /^[0-9]{12}$/,
    label: 'PRAN',
    example: '110012345678',
  },
  esicNumber: {
    pattern: /^[0-9]{10}$/,
    label: 'ESIC number',
    example: '1234567890',
  },
  // Plain 10-digit Indian mobile numbers (they start with 6-9, never 0) — the employee's own Contact Number lives
  // on the User row (validated by @Matches on Create/UpdateEmployeeDto
  // instead), but these family/emergency contact numbers live in
  // personalData like the identifiers above, so they go through the same
  // validator.
  fatherContact: {
    pattern: /^[6-9][0-9]{9}$/,
    label: "Father's contact number",
    example: '9876543210',
  },
  motherContact: {
    pattern: /^[6-9][0-9]{9}$/,
    label: "Mother's contact number",
    example: '9876543210',
  },
  emergencyContact1Number: {
    pattern: /^[6-9][0-9]{9}$/,
    label: 'Emergency contact 1 number',
    example: '9876543210',
  },
  emergencyContact2Number: {
    pattern: /^[6-9][0-9]{9}$/,
    label: 'Emergency contact 2 number',
    example: '9876543210',
  },
};

// The family and emergency phone numbers kept in personalData.
export const CONTACT_NUMBER_KEYS = [
  'fatherContact',
  'motherContact',
  'emergencyContact1Number',
  'emergencyContact2Number',
] as const;
const PHONE_KEYS = new Set<string>(CONTACT_NUMBER_KEYS);

// Throws on the first invalid identifier found in `patch` — called before
// merging a personalData patch onto the stored blob. Only checks fields
// actually present in this patch (a partial edit that doesn't touch PAN
// isn't re-validated against a possibly-already-invalid stored value).
// A postal address typed into one box: readable and printable on letters and exit documents (mirrors the frontend's
// src/utils/addressValidation.ts - the browser check is only a convenience, this is the one that holds).
export const ADDRESS_MIN_LENGTH = 10;
export const ADDRESS_MAX_LENGTH = 250;

export function assertValidAddress(patch: Record<string, unknown>): void {
  const value = patch.currentAddress;
  if (typeof value !== 'string') return;
  const address = value.trim();
  if (address === '') return;
  if (address.length < ADDRESS_MIN_LENGTH) {
    throw new BadRequestException(
      `Current Address is too short - enter the full address (at least ${ADDRESS_MIN_LENGTH} characters).`,
    );
  }
  if (address.length > ADDRESS_MAX_LENGTH) {
    throw new BadRequestException(
      `Current Address can be at most ${ADDRESS_MAX_LENGTH} characters (now ${address.length}).`,
    );
  }
}

// Every key the app itself reads or writes inside personalData. A patch may only add keys from this list (a key already
// stored on the record is always allowed back, so a form that re-sends a whole older record never fails on it).
export const KNOWN_PERSONAL_DATA_KEYS = new Set([
  'aadharNumber',
  'bankAccountHolderName',
  'bankAccountNo',
  'bankIFSC',
  'bankName',
  'bloodGroup',
  'cancelledChequeUrl',
  'currentAddress',
  'currentCTC',
  'currentOrganization',
  'dateOfBirth',
  'education',
  'emergencyContact1Name',
  'emergencyContact1Number',
  'emergencyContact2Name',
  'emergencyContact2Number',
  'esicNumber',
  'fatherContact',
  'fatherName',
  'fatherOccupation',
  'fullNameAsPerGovtId',
  'gender',
  // 'Yes' / 'No': a person with a disability is covered by ESI up to a higher wage ceiling (HR sets it).
  'hasDisability',
  // NPS: the PRAN, whether the person is enrolled ('Yes' / 'No'; blank follows the company) and their own contribution rate (%).
  'pranNumber',
  'npsEnrolled',
  'npsEmployeeRate',
  'maritalStatus',
  'motherContact',
  'motherName',
  'motherOccupation',
  // Ticked by someone in their first PF-covered job: no UAN yet (the employer gets one from EPFO), so it is not asked for.
  'noUanYet',
  'panNumber',
  'passportNumber',
  'personalEmail',
  'pfNumber',
  'previousEmployment',
  'privacyAnonymizedAt',
  'profileCompleted',
  'profileCompletedAt',
  'references',
  'relevantExperience',
  'totalExperience',
  'uanNumber',
]);

// A single text value (a name, an address, a note) longer than this is not a profile entry, it is abuse or a mistake.
export const PERSONAL_DATA_MAX_TEXT_LENGTH = 500;
// Everything in one save, as JSON.
export const PERSONAL_DATA_MAX_TOTAL_LENGTH = 20000;

function longestText(value: unknown): { path: string; length: number } | null {
  let worst: { path: string; length: number } | null = null;
  const walk = (v: unknown, path: string) => {
    if (typeof v === 'string') {
      if (v.length > PERSONAL_DATA_MAX_TEXT_LENGTH) {
        if (!worst || v.length > worst.length) {
          worst = { path, length: v.length };
        }
      }
    } else if (Array.isArray(v)) {
      v.forEach((item, i) => walk(item, `${path}[${i}]`));
    } else if (v && typeof v === 'object') {
      for (const [k, item] of Object.entries(v)) walk(item, `${path}.${k}`);
    }
  };
  walk(value, 'personalData');
  return worst;
}

/** Rejects keys the app does not know and oversized values, before a personalData patch is merged. */
export function assertPersonalDataShape(
  patch: Record<string, unknown>,
  current: Record<string, unknown>,
): void {
  const unknown = Object.keys(patch).filter(
    (key) => !KNOWN_PERSONAL_DATA_KEYS.has(key) && !(key in current),
  );
  if (unknown.length > 0) {
    throw new BadRequestException(
      `Unknown personal data field(s): ${unknown.slice(0, 5).join(', ')}.`,
    );
  }
  if (JSON.stringify(patch).length > PERSONAL_DATA_MAX_TOTAL_LENGTH) {
    throw new BadRequestException(
      `Personal data is too large (more than ${PERSONAL_DATA_MAX_TOTAL_LENGTH} characters in one save).`,
    );
  }
  const worst = longestText(patch);
  if (worst) {
    throw new BadRequestException(
      `${worst.path.replace('personalData.', '')} is too long: ${worst.length} characters, at most ${PERSONAL_DATA_MAX_TEXT_LENGTH} allowed.`,
    );
  }
}

export function assertValidIdentifiers(patch: Record<string, unknown>): void {
  assertValidAddress(patch);
  for (const [key, { pattern, label, example }] of Object.entries(
    IDENTIFIER_PATTERNS,
  )) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (typeof value !== 'string') continue;
    const normalized =
      key === 'aadharNumber' ? value.replace(/\s+/g, '') : value.trim();
    if (normalized === '') continue;
    // Phone fields: an Indian mobile number, written plain or with +91 (see common/indian-mobile.ts).
    if (PHONE_KEYS.has(key)) {
      if (!isValidIndianMobile(normalized)) {
        if (/^\+(?!\s*91)/.test(normalized)) {
          throw new BadRequestException(
            `Invalid ${label} — only Indian (+91) numbers are supported.`,
          );
        }
        throw new BadRequestException(
          `Invalid ${label} — must be a 10-digit mobile number starting with 6, 7, 8 or 9 (optionally with +91).`,
        );
      }
      continue;
    }
    if (!pattern.test(normalized)) {
      throw new BadRequestException(
        `Invalid ${label} format — expected something like ${example}.`,
      );
    }
  }
}

// The last 10 digits of a phone number, so "+91 98765 43210" and "9876543210" compare equal.
const phoneDigits = (v: unknown) =>
  typeof v === 'string' ? v.replace(/\D/g, '').slice(-10) : '';

// Family and emergency numbers are for reaching someone else: never the employee's own Contact Number, and the two
// emergency contacts must be different numbers. Father's and mother's may share one (a family landline). Checked on the
// record as it will be saved (stored values merged with this patch), so editing either side is caught.
export function assertContactNumbersDistinct(
  merged: Record<string, unknown>,
  ownContactNumber: string | null | undefined,
): void {
  const own = phoneDigits(ownContactNumber);
  if (own) {
    for (const key of PHONE_KEYS) {
      if (phoneDigits(merged[key]) === own) {
        throw new BadRequestException(
          `${IDENTIFIER_PATTERNS[key].label} cannot be your own contact number. Enter the number of the person to reach.`,
        );
      }
    }
  }
  const e1 = phoneDigits(merged.emergencyContact1Number);
  if (e1 && e1 === phoneDigits(merged.emergencyContact2Number)) {
    throw new BadRequestException(
      'Emergency contact 1 and 2 have the same number. Enter a different number for the second contact, or leave it blank.',
    );
  }
}

interface PreviousEmploymentEntry {
  documentUrl?: string;
  [key: string]: unknown;
}

// personalData's plain-string date fields (dateOfBirth, previousEmployment[]
// start/end dates) had no validation at all — the Profile.tsx form's own
// `type="date"` + `max` only constrains the native picker UI; manually
// typed digits still reach this endpoint as a raw string, and an impossible
// or implausible value (e.g. "2026-02-30", a future DOB) was persisted
// as-is, then shown back wherever that date renders (profile, any calendar/
// age display derived from it) exactly as entered. Throws on the first bad
// date found in `patch`, same "only fields actually present" scoping as
// assertValidIdentifiers above.
// An employee must be at least this old (HR record rule for every employee, whoever enters the date).
export const MIN_EMPLOYEE_AGE_YEARS = 18;

/** The latest date of birth allowed today, as YYYY-MM-DD (18th birthday is today). 29 Feb falls back to 28 Feb. */
export function latestAllowedDateOfBirth(now: Date = new Date()): string {
  const y = now.getUTCFullYear() - MIN_EMPLOYEE_AGE_YEARS;
  const m = now.getUTCMonth();
  const d = Math.min(
    now.getUTCDate(),
    new Date(Date.UTC(y, m + 1, 0)).getUTCDate(),
  );
  return new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
}

// `today` is the organisation's own calendar day (see common/org-today.ts): a date of birth is judged against it, not the UTC day.
export function assertValidDates(patch: Record<string, unknown>, today: string): void {
  if ('dateOfBirth' in patch) {
    const value = patch.dateOfBirth;
    if (typeof value === 'string' && value.trim() !== '') {
      if (!isValidCalendarDateString(value)) {
        throw new BadRequestException(
          'Invalid date of birth — must be a real calendar date (DD-MM-YYYY).',
        );
      }
      if (value > today) {
        throw new BadRequestException('Date of birth cannot be in the future.');
      }
      if (value > latestAllowedDateOfBirth(new Date(`${today}T00:00:00Z`))) {
        throw new BadRequestException(
          `An employee must be at least ${MIN_EMPLOYEE_AGE_YEARS} years old.`,
        );
      }
    }
  }
  if (Array.isArray(patch.previousEmployment)) {
    for (const entry of patch.previousEmployment as Record<string, unknown>[]) {
      for (const key of ['startDate', 'endDate'] as const) {
        const value = entry?.[key];
        if (
          typeof value === 'string' &&
          value.trim() !== '' &&
          !isValidCalendarDateString(value)
        ) {
          throw new BadRequestException(
            `Invalid previous employment ${key === 'startDate' ? 'start' : 'end'} date — must be a real calendar date (DD-MM-YYYY).`,
          );
        }
      }
      if (
        typeof entry?.startDate === 'string' &&
        typeof entry?.endDate === 'string' &&
        entry.startDate.trim() !== '' &&
        entry.endDate.trim() !== '' &&
        entry.endDate < entry.startDate
      ) {
        throw new BadRequestException(
          'Previous employment end date cannot be before its start date.',
        );
      }
    }
  }
}

// The two file-bearing fields inside the personalData JSON blob
// (cancelledChequeUrl, previousEmployment[].documentUrl) hold durable
// relativeKeys, never signed URLs (see file-token.ts) — signed fresh here
// wherever personalData is exposed, same pattern as EmployeeDocument's
// withSignedFileUrl.
export function signPersonalDataFileUrls(
  personalData: Record<string, unknown>,
  organizationId: string,
  // The employee's contact number and photo (on the record, not in the personal data): without them the profile is not complete.
  account?: { contactNumber?: string | null; profileImage?: string | null },
): Record<string, unknown> {
  const signed = { ...personalData };
  // A stored "complete" flag can be stale (saved before the required-field list grew, or a field was cleared since):
  // what is shown must reflect the data as it is now.
  if (
    signed.profileCompleted === true &&
    !isProfileComplete(signed, account ? { hasContactNumber: !!account.contactNumber, hasProfilePhoto: !!account.profileImage } : {})
  ) {
    signed.profileCompleted = false;
  }
  if (
    typeof signed.cancelledChequeUrl === 'string' &&
    signed.cancelledChequeUrl
  ) {
    // Never sign a key that points outside this organization (client-supplied JSON).
    signed.cancelledChequeUrl = isKeyAllowedForOrg(
      organizationId,
      signed.cancelledChequeUrl,
    )
      ? `/files/${signFileToken(organizationId, signed.cancelledChequeUrl)}`
      : '';
  }
  if (Array.isArray(signed.previousEmployment)) {
    signed.previousEmployment = (
      signed.previousEmployment as PreviousEmploymentEntry[]
    ).map((entry) =>
      entry && typeof entry.documentUrl === 'string' && entry.documentUrl
        ? {
            ...entry,
            documentUrl: isKeyAllowedForOrg(organizationId, entry.documentUrl)
              ? `/files/${signFileToken(organizationId, entry.documentUrl)}`
              : '',
          }
        : entry,
    );
  }
  return signed;
}

// profileCompleted is true only once every field the My Profile form marks as required is filled in (the same list as
// Profile.tsx's REQUIRED_PD_KEYS, kept in step by hand - there is no shared source of truth between them) AND the
// mandatory documents are uploaded. It used to check a 9-field subset, so a profile showed "Complete" while the form
// itself still asked for family, emergency, experience and bank-holder details.
const REQUIRED_FOR_COMPLETION = [
  'fullNameAsPerGovtId',
  'dateOfBirth',
  'gender',
  'maritalStatus',
  'currentAddress',
  'emergencyContact1Name',
  'emergencyContact1Number',
  // Needed for TDS: without a PAN the tax is deducted at the higher rate (if the company switches that on).
  'panNumber',
  // Optional (do not hold up the profile): blood group, parents, a second emergency contact, professional experience, bank details with the cancelled
  // cheque. The Aadhaar number is required only where PF or ESI applies (see aadhaarRequiredFor); the UAN only where PF applies (uanRequiredFor).
] as const;

export function isProfileComplete(
  personalData: Record<string, unknown>,
  // hasContactNumber / hasProfilePhoto: facts about the employee record (not the personal data). When given and false, the
  // profile is not complete - the same two things the completeness percentage counts.
  opts: { uanRequired?: boolean; aadhaarRequired?: boolean; pranRequired?: boolean; hasContactNumber?: boolean; hasProfilePhoto?: boolean } = {},
): boolean {
  if (opts.hasContactNumber === false || opts.hasProfilePhoto === false) return false;
  const filled = (field: string) => {
    const value = personalData[field];
    return typeof value === 'string' && value.trim().length > 0;
  };
  if (!REQUIRED_FOR_COMPLETION.every(filled)) return false;
  // Aadhaar only where PF or ESI applies to this person.
  if (opts.aadhaarRequired && !filled('aadharNumber')) return false;
  // A PRAN only where NPS applies to this person (see pranRequiredFor).
  if (opts.pranRequired && !filled('pranNumber')) return false;
  // UAN only where PF applies, and not from someone who said they have none yet (first PF job).
  return (
    !opts.uanRequired || personalData.noUanYet === true || filled('uanNumber')
  );
}

// Aadhaar is the identity proof behind the PF and ESI registrations, so it is asked for only where one of them applies to this person: the company has
// PF or ESI on and their employee category is covered by it. Otherwise it stays optional.
export function aadhaarRequiredFor(input: {
  pfEnabled: boolean;
  esiEnabled: boolean;
  employeeType?: string | null;
}): boolean {
  const d = statutoryDefaultsForType(input.employeeType);
  return (input.pfEnabled && d.pf) || (input.esiEnabled && d.esi);
}

// PF applies to this person: the company has PF on and their employee category is covered by it (an intern, trainee or
// consultant is not - see statutoryDefaultsForType). Then a UAN is asked for on the profile.
export function uanRequiredFor(input: {
  pfEnabled: boolean;
  employeeType?: string | null;
}): boolean {
  return input.pfEnabled && statutoryDefaultsForType(input.employeeType).pf;
}

// NPS applies to this person: the company has NPS on and the profile does not leave them out (npsEnrolled = 'No'). Then a PRAN is
// asked for; where NPS is off, or the person is not enrolled, it stays optional.
export function pranRequiredFor(input: { npsEnabled: boolean; personalData?: unknown }): boolean {
  if (!input.npsEnabled) return false;
  const v = (input.personalData as Record<string, unknown> | null | undefined)?.npsEnrolled;
  return !(typeof v === 'string' && v.trim().toLowerCase() === 'no');
}

// A mandatory DocumentRequirement is satisfied by any uploaded
// EmployeeDocument whose docType matches its name and whose status isn't
// REJECTED — a rejected upload still needs a valid resubmission, so it
// doesn't count. Only active requirements gate completion (a disabled
// requirement stops being expected, matching DocumentRequirement.isActive's
// own "soft-disable" semantics elsewhere).
export function areMandatoryDocumentsUploaded(
  requirements: { name: string; isMandatory: boolean; isActive: boolean }[],
  documents: { docType: string; status: string }[],
): boolean {
  return requirements
    .filter((r) => r.isMandatory && r.isActive)
    .every((r) =>
      documents.some((d) => d.docType === r.name && d.status !== 'REJECTED'),
    );
}

// Merge (not overwrite) semantics — PUT /employees/:id/personal-data sends
// only the fields being changed; anything omitted keeps its prior value.
// previousEmployment/references arrays are replaced wholesale when present
// in the patch (the client always sends the full array back), same as the
// original release's plain object-spread merge.
// mandatoryDocumentsUploaded is the caller's pre-computed
// areMandatoryDocumentsUploaded() result — kept as a plain boolean argument
// (rather than fetched in here) since this function stays DB-free/pure,
// same as before.
// Guards against a signed file link (from signPersonalDataFileUrls, always
// `/files/<token>`) being written back into storage in place of the durable
// relativeKey — e.g. Profile.tsx's save button resubmits its whole loaded
// personalData object (already signed for display) on every save, not just
// the fields the user actually changed, and the client has no way to tell
// these two shapes apart itself. A relativeKey never starts with /files/,
// so a patch value that does is treated as "this field wasn't really
// changed" and the current stored value is kept — otherwise the real
// relativeKey is silently replaced by a token that expires
// (SESSION_ASSET_TTL_SECONDS, see file-token.ts), permanently breaking the
// stored cancelled-cheque / previous-employment document reference.
function dropReSignedFileUrls(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...patch };
  if (
    typeof sanitized.cancelledChequeUrl === 'string' &&
    sanitized.cancelledChequeUrl.startsWith('/files/')
  ) {
    sanitized.cancelledChequeUrl = current.cancelledChequeUrl;
  }
  if (Array.isArray(sanitized.previousEmployment)) {
    sanitized.previousEmployment = sanitized.previousEmployment.map(
      (entry: unknown, i: number) => {
        if (
          !entry ||
          typeof entry !== 'object' ||
          typeof (entry as { documentUrl?: unknown }).documentUrl !==
            'string' ||
          !(entry as { documentUrl: string }).documentUrl.startsWith('/files/')
        ) {
          return entry;
        }
        const currentEntry = (
          current.previousEmployment as { documentUrl?: unknown }[] | undefined
        )?.[i];
        return { ...entry, documentUrl: currentEntry?.documentUrl };
      },
    );
  }
  return sanitized;
}

export function mergePersonalData(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  mandatoryDocumentsUploaded: boolean,
  opts: { uanRequired?: boolean; aadhaarRequired?: boolean; pranRequired?: boolean; hasContactNumber?: boolean; hasProfilePhoto?: boolean } = {},
): Record<string, unknown> {
  const merged = { ...current, ...dropReSignedFileUrls(current, patch) };
  const completed =
    isProfileComplete(merged, opts) && mandatoryDocumentsUploaded;
  return {
    ...merged,
    profileCompleted: completed,
    profileCompletedAt: completed
      ? (current.profileCompletedAt ?? new Date().toISOString())
      : null,
  };
}
