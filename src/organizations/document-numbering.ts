import { Prisma } from '@prisma/client';

// Token set kept in exact sync with the frontend's own copy
// (frontend/src/utils/orgValidation.js formatDocumentNumber) — the Setup
// Wizard's Live Preview renders client-side against that copy, and this is
// the version that actually gets issued, so drift between the two would
// mean "what you previewed" and "what you got" silently disagree again,
// the same class of bug this whole file exists to fix.
export interface DocumentNumberingEntry {
  label: string;
  format: string;
  resetRule: 'never' | 'monthly' | 'yearly';
  counter: number;
  lastPeriodKey: string | null;
}

// {EMPID} is the employee's own ID (e.g. DP-00002), so a payslip or letter number can carry the person it belongs to.
// It is only replaced where an employee code is given; the employee-ID sequence itself never uses it.
export const EMPLOYEE_ID_TOKEN = '{EMPID}';

// {EMPNAME} is the employee's name for a number that should read as theirs at a glance: upper case, letters and digits
// only (spaces and punctuation dropped), at most 20 characters, so it is safe in file names and can never break the
// number. The number is fixed when it is issued, so a later rename does not change documents already numbered.
export const EMPLOYEE_NAME_MAX = 20;
export function documentNameToken(name?: string | null): string {
  return (name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, EMPLOYEE_NAME_MAX);
}

// {FIRSTNAME} is the employee's first name as a person writes it (Kunal): the first word of the name, letters and digits
// only, first letter capital and the rest small, at most 20 characters.
export function documentFirstNameToken(name?: string | null): string {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? '';
  const clean = first
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, EMPLOYEE_NAME_MAX);
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
}

const MONTH_NAMES = [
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

// A date token written by the user: any mix of DD, MM, YYYY, YY, MON (Jan) and MONTH (January) with - / . _ or space
// between them, e.g. {DD-MM-YY}, {MM.DD.YYYY}, {YYYY/MM/DD}, {DDMMYYYY}. Kept in sync with the frontend copy.
export const DATE_PATTERN_TOKEN = /^(?:(?:MONTH|MON|YYYY|YY|MM|DD)[-/._ ]?)+$/;

export function dateTokenText(token: string, date: Date = new Date()): string | null {
  if (!DATE_PATTERN_TOKEN.test(token)) return null;
  const yyyy = String(date.getFullYear());
  const monthName = MONTH_NAMES[date.getMonth()];
  const parts: Record<string, string> = {
    MONTH: monthName,
    MON: monthName.slice(0, 3),
    YYYY: yyyy,
    YY: yyyy.slice(2),
    MM: String(date.getMonth() + 1).padStart(2, '0'),
    DD: String(date.getDate()).padStart(2, '0'),
  };
  return token.replace(/MONTH|MON|YYYY|YY|MM|DD/g, (m) => parts[m]);
}

export function formatDocumentNumber(
  format: string,
  counterValue: number,
  date: Date = new Date(),
  employeeCode?: string | null,
  employeeName?: string | null,
): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const monthName = MONTH_NAMES[date.getMonth()];
  return (format || '')
    .replace(/\{DD-MM-YYYY\}/g, `${dd}-${mm}-${yyyy}`)
    .replace(/\{YYYY-MM-DD\}/g, `${yyyy}-${mm}-${dd}`)
    .replace(/\{YYYY-DD-MM\}/g, `${yyyy}-${dd}-${mm}`)
    .replace(/\{DD\/MM\/YYYY\}/g, `${dd}/${mm}/${yyyy}`)
    .replace(/\{YYYYMM\}/g, `${yyyy}${mm}`)
    .replace(/\{MONTH_YYYY\}/g, `${monthName}_${yyyy}`)
    .replace(/\{MON_YYYY\}/g, `${monthName.slice(0, 3)}_${yyyy}`)
    .replace(/\{MONTH\}/g, monthName)
    .replace(/\{MON\}/g, monthName.slice(0, 3))
    .replace(/\{DD_MM_YYYY\}/g, `${dd}_${mm}_${yyyy}`)
    .replace(/\{MM_YYYY\}/g, `${mm}_${yyyy}`)
    .replace(/\{YYYY\}/g, yyyy)
    .replace(/\{MM\}/g, mm)
    .replace(/\{DD\}/g, dd)
    .replace(/\{EMPID\}/g, employeeCode ?? '')
    .replace(/\{EMPNAME\}/g, documentNameToken(employeeName))
    .replace(/\{FIRSTNAME\}/g, documentFirstNameToken(employeeName))
    .replace(/\{([A-Za-z][A-Za-z\-/._ ]*)\}/g, (match, token: string) => dateTokenText(token, date) ?? match)
    .replace(/\{(\d+)\}/g, (_match, digits: string) =>
      String(counterValue).padStart(digits.length, '0'),
    );
}

function currentPeriodKey(
  resetRule: DocumentNumberingEntry['resetRule'],
  date: Date = new Date(),
): string | null {
  if (resetRule === 'monthly') {
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}`;
  }
  if (resetRule === 'yearly') {
    return String(date.getFullYear());
  }
  return null;
}

// The counter this entry's *next* number would use, given its resetRule
// and what period it last issued in — shared by both the read-only
// preview and the real, state-mutating issue() below, so they can never
// disagree about what "next" means.
function computeNextCounter(
  entry: DocumentNumberingEntry,
  date: Date = new Date(),
): { nextCounter: number; periodKey: string | null } {
  const periodKey = currentPeriodKey(entry.resetRule, date);
  const nextCounter =
    entry.resetRule !== 'never' && periodKey !== entry.lastPeriodKey
      ? 1
      : entry.counter + 1;
  return { nextCounter, periodKey };
}

// Non-mutating preview of the *next* formatted document number — shown in
// the Setup Wizard. Does not consume a number.
export function previewDocumentNumber(
  entry: DocumentNumberingEntry,
  sampleEmployeeCode?: string | null,
  sampleEmployeeName?: string | null,
): string {
  const { nextCounter } = computeNextCounter(entry);
  return formatDocumentNumber(
    entry.format,
    nextCounter,
    new Date(),
    sampleEmployeeCode,
    sampleEmployeeName,
  );
}

// Each letter type is numbered from its own entry (Organization Settings > Document Numbering). A type with no entry shares
// this one sequence; a company can change its format by saving a documentNumbering.letter entry, else this default applies.
export const LETTER_DOC_TYPE = 'letter';
export const LETTER_NUMBER_FORMAT = 'REF/{YYYY}/{00001}';

/** The numbering entry a letter template takes its number from: its own (variants "key#n" use the base key), else the shared one. */
export function letterDocType(numbering: unknown, templateKey: string): string {
  const key = templateKey.split('#')[0];
  const entry = (numbering as Record<string, { format?: unknown }> | null | undefined)?.[key];
  return typeof entry?.format === 'string' && entry.format.trim() ? key : LETTER_DOC_TYPE;
}

function defaultEntry(docType: string): DocumentNumberingEntry {
  if (docType === LETTER_DOC_TYPE) {
    return { label: 'Letters', format: LETTER_NUMBER_FORMAT, resetRule: 'yearly', counter: 0, lastPeriodKey: null };
  }
  return {
    label: docType,
    format: `${docType.toUpperCase()}-{0001}`,
    resetRule: 'never',
    counter: 0,
    lastPeriodKey: null,
  };
}

// Actually issues (and persists) the next number for `docType` — the real
// counterpart to previewDocumentNumber. Must be called with a transaction
// client so the row lock below and whatever insert/update is creating the
// numbered document happen atomically, same reasoning and same pattern as
// EmployeeIdService (which this now delegates to for the 'employeeId'
// type) — two concurrent callers in the same org serialize on the lock
// instead of both reading the same counter and colliding.
export async function issueDocumentNumber(
  tx: Prisma.TransactionClient,
  organizationId: string,
  docType: string,
  // The date the number's date tokens ({DD_MM_YYYY}, {MM_YYYY}...) show. Defaults to today; a payslip passes its payroll
  // month so the number says which period it is for, not the day it happened to be calculated. The counter and its
  // reset period still follow the day of issue, so numbers stay unique.
  displayDate: Date = new Date(),
  // The employee's ID, for formats that contain {EMPID}.
  employeeCode?: string | null,
  // The employee's name, for formats that contain {EMPNAME}.
  employeeName?: string | null,
): Promise<string> {
  const rows = await tx.$queryRaw<{ documentNumbering: unknown }[]>`
    SELECT "documentNumbering" FROM organizations WHERE id = ${organizationId} FOR UPDATE
  `;
  const org = rows[0];
  if (!org) throw new Error(`Organization ${organizationId} not found`);

  const numbering = (org.documentNumbering ?? {}) as Record<
    string,
    DocumentNumberingEntry
  >;
  const entry = numbering[docType] ?? defaultEntry(docType);

  const { nextCounter, periodKey } = computeNextCounter(entry);
  const formatted = formatDocumentNumber(
    entry.format,
    nextCounter,
    displayDate,
    employeeCode,
    employeeName,
  );

  const updatedEntry: DocumentNumberingEntry = {
    ...entry,
    counter: nextCounter,
    lastPeriodKey: periodKey,
  };
  await tx.organization.update({
    where: { id: organizationId },
    data: {
      documentNumbering: {
        ...numbering,
        [docType]: updatedEntry,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  return formatted;
}
