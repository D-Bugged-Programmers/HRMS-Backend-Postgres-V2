// Purpose: the rules of the dated roster as plain functions: what a valid entry is, what a date range may be, and what an employee is
//   told when they have nothing to see.
// Important: pure (no database, no clock). A roster is separate from the usual shift of a department: nothing here reads or writes it.
import { BadRequestException } from '@nestjs/common';
import { dmyText } from '../payroll/format-date';

export const MAX_RANGE_DAYS = 62;
export const MAX_ENTRIES_PER_REQUEST = 200;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const isCalendarDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** A range of whole days, first to last, at most MAX_RANGE_DAYS long; anything else is refused with a plain message. */
export function assertRange(from: string, to: string): void {
  if (!isCalendarDate(from) || !isCalendarDate(to)) throw new BadRequestException('Choose a valid start and end date.');
  if (to < from) throw new BadRequestException('The end date is before the start date.');
  if (daysBetween(from, to) + 1 > MAX_RANGE_DAYS) throw new BadRequestException(`Choose at most ${MAX_RANGE_DAYS} days at a time.`);
}

export interface EntryInput {
  employeeId: string;
  date: string;
  kind: 'SHIFT' | 'DAY_OFF';
  label?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  breakMinutes?: number | null;
  note?: string | null;
}

export interface EntryData {
  kind: 'SHIFT' | 'DAY_OFF';
  label: string | null;
  startTime: string | null;
  endTime: string | null;
  breakMinutes: number | null;
  note: string | null;
}

const clean = (v?: string | null) => (v?.trim() ? v.trim() : null);

/** The stored shape of an entry. A SHIFT needs both times (an end before the start is a shift that ends the next day); a DAY_OFF keeps none. */
export function entryData(input: EntryInput): EntryData {
  if (!isCalendarDate(input.date)) throw new BadRequestException(`"${String(input.date)}" is not a valid date (use YYYY-MM-DD).`);
  const note = clean(input.note);
  if (input.kind === 'DAY_OFF') return { kind: 'DAY_OFF', label: clean(input.label), startTime: null, endTime: null, breakMinutes: null, note };
  const { startTime, endTime } = input;
  if (!startTime || !endTime || !TIME_RE.test(startTime) || !TIME_RE.test(endTime)) {
    throw new BadRequestException(`A shift on ${dmyText(input.date)} needs a start and an end time as HH:mm.`);
  }
  if (startTime === endTime) throw new BadRequestException(`The shift on ${dmyText(input.date)} starts and ends at the same time.`);
  const breakMinutes = input.breakMinutes ?? 0;
  const span = ((Number(endTime.slice(0, 2)) * 60 + Number(endTime.slice(3)) - (Number(startTime.slice(0, 2)) * 60 + Number(startTime.slice(3)))) + 1440) % 1440;
  if (!Number.isInteger(breakMinutes) || breakMinutes < 0 || breakMinutes >= span) {
    throw new BadRequestException(`The break on ${dmyText(input.date)} must be a whole number of minutes, shorter than the shift.`);
  }
  return { kind: 'SHIFT', label: clean(input.label), startTime, endTime, breakMinutes, note };
}

/** One entry per person and day in a request: a repeat would silently overwrite the other. */
export function assertNoRepeats(entries: Pick<EntryInput, 'employeeId' | 'date'>[]): void {
  const seen = new Set<string>();
  for (const e of entries) {
    const key = `${e.employeeId}|${e.date}`;
    if (seen.has(key)) throw new BadRequestException(`The request names ${e.date} twice for the same person.`);
    seen.add(key);
  }
}

/**
 * What the employee is told about a period: PUBLISHED (there is a roster to show), NOT_PUBLISHED (the people who plan it have entries
 * for the period that are still drafts: the content stays private, only that it is coming), or NONE (nothing has been planned).
 */
export function rosterState(published: number, drafts: number): 'PUBLISHED' | 'NOT_PUBLISHED' | 'NONE' {
  if (published > 0) return 'PUBLISHED';
  return drafts > 0 ? 'NOT_PUBLISHED' : 'NONE';
}
